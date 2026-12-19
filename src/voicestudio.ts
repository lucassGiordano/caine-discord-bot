import { config } from './config';

export class VoiceStudioError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
  }
}

/** Short probe used by /estado. */
export async function health(): Promise<Record<string, unknown>> {
  const res = await fetch(`${config.voiceStudioUrl}/health`, { signal: AbortSignal.timeout(5000) });
  return (await res.json()) as Record<string, unknown>;
}

/**
 * Status codes worth trying again: the local backend answers 429 while its only
 * GPU worker is busy (seen in backend.log while several lines were queued) and
 * 503 while it is still loading. Neither means the text is wrong.
 */
export function isRetriableTtsStatus(status: number): boolean {
  // 0 = the request never got an answer (backend restarting, socket closed).
  return status === 0 || status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * Text -> raw PCM (24 kHz, signed 16-bit, mono) straight from the local backend.
 * `voice` accepts a saved profile name ("CAINE") or its profile id.
 */
export async function synthesize(text: string, voice = config.voiceProfile): Promise<Buffer> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (config.voiceStudioKey) headers.Authorization = `Bearer ${config.voiceStudioKey}`;

  const body = JSON.stringify({
    model: config.ttsModel,
    input: text,
    voice,
    response_format: 'pcm',
    speed: config.speed,
    num_step: config.numStep,
    seed: config.seed,
    guidance_scale: config.guidance,
  });

  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await requestSpeech(headers, body);
    } catch (error) {
      lastError = error;
      const status = error instanceof VoiceStudioError ? error.status : 0;
      if (attempt >= 2 || !isRetriableTtsStatus(status)) throw error;
      // A dropped line is a hole in the middle of an answer; half a second of
      // patience is cheaper than a sentence the person never hears.
      console.warn(`[voice] el backend respondió ${status || 'sin respuesta'}: reintento ${attempt + 1}/2`);
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    }
  }
  throw lastError;
}

async function requestSpeech(headers: Record<string, string>, body: string): Promise<Buffer> {
  const res = await fetch(`${config.voiceStudioUrl}/v1/audio/speech`, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(300_000),
  });

  if (!res.ok) {
    let code: string | undefined;
    let detail = `HTTP ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      code = body.error?.code;
      detail = body.error?.message || detail;
    } catch {
      /* non-JSON error body */
    }
    if (code === 'model_licence_not_accepted' || res.status === 403) {
      detail += '\n→ Abre VoiceStudio, acepta la licencia del motor OmniVoice y descarga el modelo.';
    }
    throw new VoiceStudioError(detail, res.status, code);
  }

  return Buffer.from(await res.arrayBuffer());
}

/** Split a reply into speakable chunks so playback can start before the LLM finishes. */
export function toSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?…])\s+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 1)
    .flatMap((part) => (part.length > 220 ? part.split(/,\s+/).filter(Boolean) : [part]));
}
