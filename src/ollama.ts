import { config } from './config';

/**
 * The model answered with nothing at all.
 *
 * A distinct type because it is the one failure the person on the other side can
 * perceive as "the bot ignored me": no sentence, no sound, no error in their
 * client. The turn handler answers it out loud instead of leaving dead air.
 */
export class EmptyAnswerError extends Error {}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/**
 * Load the model into memory before anyone speaks.
 *
 * Measured with `bench --preset=normal --tts`: the first reply after a load paid
 * 70,9 s of LLM and 131,9 s of TTS — the two engines fighting for the last
 * 400 MB of a 6 GB card. Every later reply in that run was 3,8-5,7 s + 3,5-4,1 s.
 * Paying that once at boot, in the right order (TTS first, then the LLM), turns
 * a two-minute wait into a normal turn.
 */
export async function warmModel(): Promise<void> {  const started = Date.now();
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.ollamaModel,
      messages: [{ role: 'user', content: 'hola' }],
      stream: false,
      think: false,
      keep_alive: '30m',
      options: {
        num_predict: 1,
        num_gpu: config.ollamaNumGpu,
        num_ctx: config.ollamaNumCtx,
      },
    }),
    signal: AbortSignal.timeout(300_000),
  });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  await res.json();
  console.log(
    `[bot] LLM \`${config.ollamaModel}\` caliente en ${((Date.now() - started) / 1000).toFixed(1)} s`,
  );
}

/**
 * Ask Ollama to drop everything it keeps resident.
 *
 * At boot the previous process may still hold the 12B in VRAM. On a 6 GB card
 * that is the difference between the TTS loading in 3 s and loading in 47 s
 * (measured), and a slow TTS is a bot that answers 60 s late — the user reads
 * that as "no me escucha". The warm-up order is worthless if a stale model is
 * still sitting there.
 */
export async function freeVram(): Promise<string[]> {
  try {
    const res = await fetch(`${config.ollamaUrl}/api/ps`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { models?: Array<{ name?: string }> };
    const names = (data.models ?? []).map((model) => model.name).filter((name): name is string => Boolean(name));
    await Promise.all(
      names.map((model) =>
        fetch(`${config.ollamaUrl}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model, keep_alive: 0 }),
        }).catch(() => undefined),
      ),
    );
    return names;
  } catch {
    return [];
  }
}

/** One-shot chat completion against the local Ollama server. */
export async function chat(messages: ChatMessage[]): Promise<string> {
  let text = '';
  await chatStream(messages, {
    onSentence: () => undefined,
    onDelta: (delta) => {
      text += delta;
    },
  });
  return text.trim();
}

/** Split off every complete sentence already sitting in the buffer. */
function takeSentences(buffer: string): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  let rest = buffer;
  for (;;) {
    const match = rest.match(/^([\s\S]*?[.!?…]+)(\s+|$)/);
    if (!match) break;
    const sentence = match[1].trim();
    // A one-word fragment ("¡Corran!") is not worth its own TTS call: keep it
    // in the buffer so it rides along with the sentence that follows. A long
    // sentence is NOT cut at a comma: a fragment without its closing
    // punctuation changes the clone's intonation, and the voice already
    // drifts sentence to sentence.
    if (sentence.split(/\s+/).length < 2) break;
    sentences.push(sentence);
    rest = rest.slice(match[0].length);
  }
  return { sentences, rest };
}

/**
 * How many sentences this turn is allowed to spend.
 *
 * A 4B model asks for "one or two sentences" and still writes six, and every
 * extra sentence is 3 s of speech plus 4 s of TTS on the 6 GB card. The cap is
 * enforced here, not left to the prompt; only an explicit request for a story
 * unlocks the long budget.
 */
export function replyBudget(text: string): number {
  // A joke is a two-line number, not a story: "contame un chiste" must not
  // unlock the long budget through the word "contame".
  if (/\b(chiste|broma|humorada)\b/i.test(text)) return config.ollamaShortSentences;
  const wantsStory =
    /\b(historia|cuento|relato|cuéntame|contame|conta|expl[ií]c\w*|explay|detallad|resum|poema|narra)\b/i.test(
      text,
    );
  return wantsStory ? config.ollamaMaxSentences : config.ollamaShortSentences;
}

/**
 * Streaming completion. `onSentence` fires as soon as a full sentence is
 * available, so the first line can be synthesised and played while the model
 * is still writing the next one — the difference between "waits 4 s, then
 * speaks" and "speaks at 1 s".
 *
 * `maxSentences` is a safety net: an answer is allowed to be a story, but a
 * model that starts rambling is stopped at the ceiling instead of speaking for
 * a minute.
 */
export interface StreamHooks {
  onSentence: (sentence: string) => void;
  onDelta?: (delta: string) => void;
  /** Called once, the moment the first token of the answer lands. */
  onFirstToken?: (ms: number) => void;
  /** Barge-in: aborting this stops generation and releases the turn. */
  signal?: AbortSignal;
}

export async function chatStream(
  messages: ChatMessage[],
  hooks: StreamHooks,
  maxSentences = config.ollamaMaxSentences,
): Promise<string> {
  const { onSentence, onDelta, onFirstToken, signal } = hooks;
  const startedAt = Date.now();
  const res = await fetch(`${config.ollamaUrl}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.ollamaModel,
      messages,
      stream: true,
      // Thinking models spend the whole budget reasoning and return empty
      // content; a spoken call needs the answer, not the chain of thought.
      think: false,
      // Keep the model in RAM between turns so a reply never pays the load.
      keep_alive: '30m',
      options: {
        temperature: config.ollamaTemperature,
        // Enough for a story on request; a short answer stops on its own.
        num_predict: config.ollamaMaxTokens,
        num_gpu: config.ollamaNumGpu,
        num_ctx: config.ollamaNumCtx,
        repeat_penalty: config.ollamaRepeatPenalty,
        top_p: config.ollamaTopP,
      },
    }),
    signal: signal ?? AbortSignal.timeout(120_000),
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '');
    throw new Error(`Ollama respondió ${res.status}: ${text.slice(0, 200)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  let text = '';
  let pending = '';
  const spoken: string[] = [];
  let capped = false;
  let firstTokenAt = 0;

  for (;;) {
    if (capped) break;
    const { done, value } = await reader.read();
    if (done) break;
    raw += decoder.decode(value, { stream: true });

    let newline = raw.indexOf('\n');
    while (newline >= 0) {
      const line = raw.slice(0, newline).trim();
      raw = raw.slice(newline + 1);
      newline = raw.indexOf('\n');
      if (!line) continue;

      const chunk = JSON.parse(line) as { message?: { content?: string }; error?: string };
      // Ollama reports a failed load or a generation error inside the stream. It
      // used to be ignored (no `message`, no delta), so the turn ended in silence
      // with "0 frase(s)" and nothing in the log: measured on 2026-11-18, the 12B
      // came back empty after 48,5 s because the TTS held the VRAM.
      if (chunk.error) throw new Error(`Ollama: ${chunk.error}`);
      // Newlines are structural for the model, not for the ear: flatten them so
      // a paragraph break is not read as a pause or a stop.
      const delta = (chunk.message?.content ?? '').replace(/[ \t]*\n[\s]*/g, ' ');
      if (!delta) continue;
      if (!firstTokenAt) {
        firstTokenAt = Date.now();
        onFirstToken?.(firstTokenAt - startedAt);
      }
      text += delta;
      pending += delta;
      onDelta?.(delta);

      const { sentences, rest } = takeSentences(pending);
      pending = rest;
      for (const sentence of sentences) {
        spoken.push(sentence);
        onSentence(sentence);
        if (spoken.length >= maxSentences) {
          capped = true;
          break;
        }
      }
      if (capped) break;
    }
  }

  if (capped) {
    await reader.cancel().catch(() => undefined);
    console.log(`[llm] tope de ${maxSentences} frases alcanzado: corto la respuesta`);
    return spoken.join(' ');
  }

  const tail = pending.replace(/\s+/g, ' ').trim();
  if (tail.length > 1) onSentence(tail);
  // No text, no sentence, no sound. Returning '' here made the turn end in
  // silence and look like the bot ignored the person; say what happened instead.
  if (!text.trim() && spoken.length === 0) {
    throw new EmptyAnswerError(
      'Ollama devolvió una respuesta vacía (VRAM/RAM justa: cerrá OBS o usá /modo rapido)',
    );
  }
  return text.trim();
}

/** Keep a bounded per-channel history so a call can be a conversation. */
export class History {
  private readonly turns = new Map<string, ChatMessage[]>();

  constructor(
    private readonly limit = 12,
    /** Character sheet for this session; the persona can change at runtime. */
    private system = config.systemPrompt,
  ) {}

  /** Swap the character without dropping what was already said. */
  setSystem(prompt: string): void {
    this.system = prompt;
  }

  add(channelId: string, message: ChatMessage): void {
    const list = this.turns.get(channelId) ?? [];
    list.push(message);
    this.turns.set(channelId, list.slice(-this.limit));
  }

  /**
   * The messages as the model sees them: the character sheet, then the stored
   * turns. Deliberately no per-turn parameter.
   *
   * Ollama reuses the KV of the longest common prefix, and in this build that
   * only works when the new prompt extends the previous one exactly. Anything
   * added outside the history — a hint on the system message, or a hint on the
   * last user turn that is not stored — diverges at that point and the model
   * re-reads the whole 370-token sheet. Measured 2026-11-18 on the 12B in CPU:
   * 18-20 s per turn against 2,8 s with the hinted turn kept in the history.
   * So the hint belongs in the stored user message (see `onUtterance`).
   */
  messages(channelId: string): ChatMessage[] {
    return [
      { role: 'system', content: this.system },
      ...(this.turns.get(channelId) ?? []),
    ];
  }

  reset(channelId: string): void {
    this.turns.delete(channelId);
  }

  /** The turns of a channel, for persisting them across a restart. */
  snapshot(channelId: string): ChatMessage[] {
    return this.turns.get(channelId) ?? [];
  }

  restore(channelId: string, messages: ChatMessage[]): void {
    if (!messages.length) return;
    this.turns.set(channelId, messages.slice(-this.limit));
  }
}
