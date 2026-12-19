import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  PermissionsBitField,
  type ChatInputCommandInteraction,
  type Guild,
} from 'discord.js';
import type { VoiceConnection } from '@discordjs/voice';
import { VoiceBot } from './audio';
import { CHARACTERS, characterFor, isCharacter, turnHint } from './characters';
import { config } from './config';
import { PendingPhrases, decideWhileBusy } from './gate';
import { Listener, warmTranscriber, type UtteranceTimings } from './listen';
import { EmptyAnswerError, History, chat, chatStream, freeVram, replyBudget, warmModel } from './ollama';
import { isPreset, presetDescription, resolvePreset, PRESETS, type PresetName } from './presets';
import {
  addNote,
  clearNotes,
  dropHistory,
  flushState,
  guildEntries,
  guildState,
  historySnapshot,
  loadState,
  saveHistory,
  setGuild,
} from './state';
import { mentionsAny } from './trigger';
import { health, synthesize, toSentences } from './voicestudio';

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

const bot = new VoiceBot();
// 8 turns: every turn re-enters the prompt prefill, and on CPU that costs real
// seconds — a longer memory made Caine noticeably slower to answer.
const history = new History(8);
const voices = new Map<string, string>();

type ListenMode = 'off' | 'mencion' | 'todos';
const listenModes = new Map<string, ListenMode>();
const presets = new Map<string, PresetName>();
const guildCharacters = new Map<string, string>();
const listener = new Listener();
const attached = new Map<string, VoiceConnection>();

// Restore what the bot knew before this process started: mode, character,
// voice, notes and the last turns of each channel.
loadState();
for (const [guildId, saved] of guildEntries()) {
  if (saved.preset && isPreset(saved.preset)) presets.set(guildId, saved.preset);
  if (saved.character) guildCharacters.set(guildId, saved.character);
  if (saved.voice) voices.set(guildId, saved.voice);
  if (saved.listen === 'off' || saved.listen === 'mencion' || saved.listen === 'todos') {
    listenModes.set(guildId, saved.listen);
  }
}
for (const [channelId, messages] of Object.entries(historySnapshot())) {
  history.restore(channelId, messages);
}
const busy = new Set<string>();
/** One in-flight answer per guild, so a barge-in can cancel generation. */
const activeReplies = new Map<string, AbortController>();
/** Milliseconds from the utterance closing to the first sound, per guild. */
const firstSoundMs = new Map<string, number>();
/** When the current turn started, so audio.ts can report the first sound. */
const turnStartedAt = new Map<string, number>();
/** TTS time of the first line of the turn, so "sonido" can be split in two. */
const firstRenderMs = new Map<string, number>();

/**
 * A phrase that arrived while a reply was in flight. Newest wins: in a live call
 * the 12B took long enough that the person repeated themselves and the repeat
 * was discarded ("ocupado con otra respuesta"), which reads as a deaf bot.
 */
const pendingUtterances = new PendingPhrases<{
  userId: string;
  text: string;
  timings: UtteranceTimings;
}>();
/**
 * Guilds whose current answer was cancelled on purpose because a newer phrase
 * arrived before anything sounded. Only used to name the interruption correctly
 * in the log: "hablaron encima" is a different situation from "la reemplacé".
 */
const replacedTurns = new Set<string>();
/**
 * What Caine just said, in the last minute. A user on speakers has their own
 * mic pick up the bot's voice: the ASR then hands back Caine's own line and the
 * turn answers an echo. Those words are the only reliable fingerprint.
 */
const spokenLines: Array<{ text: string; at: number }> = [];

function spokenWords(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ ]+/g, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2);
}

/** True when the transcript is mostly words Caine himself said a moment ago. */
function isOwnEcho(text: string): boolean {
  const now = Date.now();
  while (spokenLines.length > 0 && now - spokenLines[0].at > 60_000) spokenLines.shift();
  const heard = spokenWords(text);
  if (heard.length < 3 || spokenLines.length === 0) return false;
  const said = new Set(spokenLines.flatMap((line) => spokenWords(line.text)));
  const hits = heard.filter((word) => said.has(word)).length;
  return hits / heard.length >= 0.7;
}

function presetFor(guildId: string | null): PresetName {
  const chosen = (guildId && presets.get(guildId)) || config.preset;
  return isPreset(chosen) ? chosen : 'normal';
}

function characterOf(guildId: string | null) {
  return characterFor((guildId && guildCharacters.get(guildId)) || config.character);
}

function voiceFor(guildId: string | null): string {
  return (guildId && voices.get(guildId)) || characterOf(guildId).voice || config.voiceProfile;
}

async function onUtterance(
  guild: Guild,
  channelId: string,
  userId: string,
  text: string,
  timings: UtteranceTimings,
): Promise<void> {
  const mode = listenModes.get(guild.id) ?? 'off';
  const member = await guild.members.fetch(userId).catch(() => null);
  const who = member?.user.username ?? userId;
  const character = characterOf(guild.id);
  const named = mentionsAny(text, character.triggers);

  // Every captured utterance is logged: silence from the bot must always be
  // explainable from the log alone.
  console.log(`[listen] "${text}" | usuario=${who} modo=${mode} nombrado=${named}`);

  if (member?.user.bot) return;
  if (isOwnEcho(text)) {
    // Speaker bleed, not a person: answering it starts a loop with himself.
    console.log('[listen] eco de mi propia voz: no respondo');
    return;
  }
  if (mode === 'off') {
    console.log('[listen] modo off: no respondo (usá /escuchar modo:mencion)');
    return;
  }
  if (mode === 'mencion' && !named) {
    console.log(`[listen] sin mención a "${character.name}": no respondo`);
    return;
  }
  if (busy.has(guild.id)) {
    // Nothing has sounded yet, so the pending answer exists only in this
    // process: replacing it costs nothing the person can perceive, and the new
    // phrase is what they actually want answered. Dropping it instead is what
    // made the live test look like the bot had gone deaf while it was thinking.
    if (decideWhileBusy(firstSoundMs.has(guild.id)) === 'replace') {
      console.log('[listen] llegó otra frase antes de que suene: reemplazo la respuesta pendiente');
      replacedTurns.add(guild.id);
      activeReplies.get(guild.id)?.abort();
      bot.stop(guild);
    } else {
      console.log('[listen] ocupado: guardo esta frase para cuando termine');
    }
    pendingUtterances.offer(guild.id, { userId, text, timings });
    return;
  }

  const preset = await resolvePreset(presetFor(guild.id));
  busy.add(guild.id);
  const started = Date.now();
  turnStartedAt.set(guild.id, started);
  firstSoundMs.delete(guild.id);
  firstRenderMs.delete(guild.id);
  const controller = new AbortController();
  activeReplies.set(guild.id, controller);

  let firstTokenMs = 0;
  let firstSentenceMs = 0;
  let sentences = 0;
  let lastLine: Promise<void> | undefined;
  // The character can be switched mid-call; the history survives it.
  history.setSystem(character.persona);

  // Play each sentence the moment the model finishes it: the first line only
  // waits for the first sentence, not for the whole answer. The rest pile up in
  // the audio queue, so a longer answer is spoken without gaps.
  const speak = (sentence: string) => {
    try {
      lastLine = bot.say(guild, sentence, voiceFor(guild.id));
    } catch (error) {
      // The voice session is gone (someone ran /salir, or Discord dropped the
      // connection). Every later sentence would fail the same way, and the live
      // log showed one identical error per sentence: stop generating instead.
      console.error('[listen] no pude encolar la frase:', (error as Error).message);
      controller.abort();
    }
  };

  const queue = (sentence: string) => {
    sentences += 1;
    spokenLines.push({ text: sentence, at: Date.now() });
    if (!firstSentenceMs) {
      firstSentenceMs = Date.now() - started;
      console.log(`[listen] primera frase lista en ${(firstSentenceMs / 1000).toFixed(1)} s`);
    }
    speak(sentence);
  };

  let answer = '';
  try {
    // The hint is per-turn: who is talking, plus the preset's nudge to open with
    // a short sentence. It goes INSIDE the stored user turn because Ollama only
    // reuses the KV of the exact previous prompt: a hint that lived outside the
    // history diverged at the previous user message and forced a full
    // re-evaluation (measured 2026-11-18: 18-20 s per turn on the 12B in CPU
    // against 2,8 s when the hinted turn is part of the history).
    const hint = turnHint(character, text, preset.hint, who, guildState(guild.id).notes);
    history.add(channelId, { role: 'user', content: hint ? `${text}\n\n(${hint})` : text });
    saveHistory(channelId, history.snapshot(channelId));
    answer = await chatStream(
      history.messages(channelId),
      {
        onSentence: queue,
        onFirstToken: (ms) => {
          firstTokenMs = ms;
        },
        signal: controller.signal,
      },
      replyBudget(text),
    );
    if (!answer) return;
    history.add(channelId, { role: 'assistant', content: answer });
    saveHistory(channelId, history.snapshot(channelId));
    await lastLine;
  } catch (error) {
    if (controller.signal.aborted) {
      if (replacedTurns.delete(guild.id)) {
        console.log('[listen] respuesta reemplazada por la frase nueva');
      } else {
        // The specific cause is logged where the abort happens (barge-in, a lost
        // voice connection); asserting one here would lie in the other case.
        console.log('[listen] respuesta cortada antes de terminar');
      }
    } else if (error instanceof EmptyAnswerError) {
      // Nothing was said and nothing will be. Silence is indistinguishable from
      // being ignored, so say what happened in one short line.
      console.error('[listen] respuesta vacía:', (error as Error).message);
      try {
        await bot.say(guild, 'Uy, me quedé en blanco. ¿Me lo repites?', voiceFor(guild.id));
      } catch (sayError) {
        console.error('[listen] tampoco pude avisar:', (sayError as Error).message);
      }
    } else {
      console.error('[listen] no pude responder:', (error as Error).message);
    }
  } finally {
    replacedTurns.delete(guild.id);
    // A barge-in already cleared these, and the next turn may own them by now:
    // deleting them here would leave two answers running at once and drop the
    // controller of the turn that is actually speaking.
    const owner = activeReplies.get(guild.id) === controller;
    if (owner) {
      activeReplies.delete(guild.id);
      busy.delete(guild.id);
    }
    const total = ((Date.now() - started) / 1000).toFixed(1);
    // End to end from the moment the phrase closed, so the number can be checked
    // against a stopwatch: ASR + the turn that starts once the text exists.
    const endToEnd = (((Date.now() - started + timings.asrMs) / 1000)).toFixed(1);
    const heard = firstSoundMs.get(guild.id);
    const tts1 = firstRenderMs.get(guild.id);
    // A first line that takes more than 6 s is not this bot's normal 2,5-3 s:
    // on this 6 GB card it means the TTS reloaded because something else was
    // holding the VRAM (measured 3,2 s with the machine free, 13,3 s with OBS).
    const slowTts = tts1 !== undefined && tts1 > 6000 ? ' | TTS lento: mirá la VRAM (nvidia-smi)' : '';
    console.log(
      `[turno] asr=${(timings.asrMs / 1000).toFixed(1)}s (${timings.audioSeconds.toFixed(1)}s de voz) | ` +
        `llm=${(firstTokenMs / 1000).toFixed(1)}s/${(firstSentenceMs / 1000).toFixed(1)}s | ` +
        `tts1=${tts1 === undefined ? '-' : `${(tts1 / 1000).toFixed(1)}s`} | ` +
        `sonido=${heard === undefined ? '-' : `${(heard / 1000).toFixed(1)}s`} | ` +
        `turno=${total}s | total=${endToEnd}s | ${sentences} frase(s) | ${preset.label} | ${config.ollamaModel}` +
        `${slowTts}${owner ? '' : ' | interrumpido'}`,
    );
    // Whatever arrived while this answer was audible gets answered now, instead
    // of being thrown away for being early. `take` is destructive: a phrase is
    // answered once, never twice.
    const queued = owner ? pendingUtterances.take(guild.id) : undefined;
    if (queued) {
      void onUtterance(guild, channelId, queued.userId, queued.text, queued.timings);
    }
  }
}

// A dead VoiceStudio backend fails once per sentence, and forty identical
// lines bury the one that explains the silence. Print each distinct failure
// once every 30 s and always say what to do about it.
let lastAsrError = '';
let lastAsrErrorAt = 0;
function logAsrError(error: Error): void {
  const now = Date.now();
  const unreachable = /ECONNREFUSED|Unable to connect|fetch failed|Failed to fetch/i.test(error.message);
  const hint = unreachable ? ' VoiceStudio está caído: volvé a correr start-bot.ps1.' : '';
  if (error.message === lastAsrError && now - lastAsrErrorAt < 30_000) return;
  lastAsrError = error.message;
  lastAsrErrorAt = now;
  console.error(`[listen] no pude transcribir: ${error.message}${hint}`);
}

function attachListener(guild: Guild, channelId: string): void {
  const connection = bot.connectionFor(guild);
  if (!connection) {
    console.warn('[listen] no hay conexión de voz para enganchar el receptor');
    return;
  }
  if (attached.get(guild.id) === connection) return;
  attached.set(guild.id, connection);
  listener.attach(
    connection,
    (userId, text, timings) => void onUtterance(guild, channelId, userId, text, timings),
    (error) => logAsrError(error),
    (userId, loudMs) => {
      // Barge-in: someone talked over the answer for long enough to mean it.
      // Drop the rest both in the speaker and in the model, so the new sentence
      // is not answered after a 20 s monologue nobody wanted.
      if (userId === client.user?.id) return;
      const controller = activeReplies.get(guild.id);
      if (!controller) return;
      // Nothing is playing yet: cancelling here deletes an answer the user never
      // heard and cannot know existed. The log showed exactly that — the TTS was
      // still rendering, the person repeated the question, and the reply died at
      // "sonido=-" while he waited in silence. Barge-in is for cutting audio
      // that is audible, so it only applies after the first line sounded.
      if (!firstSoundMs.has(guild.id)) {
        console.log(`[listen] hablaron antes de que suene (${(loudMs / 1000).toFixed(1)} s): dejo la respuesta seguir`);
        return;
      }
      console.log(`[listen] barge-in: ${(loudMs / 1000).toFixed(1)} s de voz, corto la respuesta`);
      controller.abort();
      activeReplies.delete(guild.id);
      busy.delete(guild.id);
      bot.stop(guild);
    },
  );
  console.log(`[listen] receptor enganchado en el canal ${channelId}`);
}

function requireGuild(interaction: ChatInputCommandInteraction) {
  if (!interaction.inCachedGuild()) throw new Error('Este comando solo funciona dentro de un servidor.');
  return interaction.guild;
}

const ephemeral = { flags: MessageFlags.Ephemeral } as const;

async function handle(interaction: ChatInputCommandInteraction): Promise<void> {
  const guild = requireGuild(interaction);

  switch (interaction.commandName) {
    case 'unirse': {
      const channel = interaction.member.voice.channel;
      if (!channel) {
        await interaction.reply({ content: 'Entra a un canal de voz primero.', ...ephemeral });
        return;
      }
      const me = guild.members.me;
      const permissions = channel.permissionsFor(me ?? interaction.user);
      if (!permissions?.has(PermissionsBitField.Flags.Connect) || !permissions.has(PermissionsBitField.Flags.Speak)) {
        await interaction.reply({
          content: `Me faltan permisos en ${channel.name}: necesito **Conectar** y **Hablar**.`,
          ...ephemeral,
        });
        return;
      }
      bot.join(channel);
      // Listening on by default so "join and talk" works without a second
      // command; only utterances naming the bot get an answer.
      if (!listenModes.has(guild.id)) listenModes.set(guild.id, 'mencion');
      attachListener(guild, channel.id);
      const modo = listenModes.get(guild.id);
      const character = characterOf(guild.id);
      const escucha =
        modo === 'off'
          ? 'no escucho (activa con /escuchar)'
          : modo === 'todos'
            ? 'escucho a cualquiera'
            : `te escucho si dices "${character.triggers[0]}"`;
      await interaction.reply({
        content:
          `Listo, estoy en **${channel.name}** como **${character.name}** con la voz \`${voiceFor(guild.id)}\` · ` +
          `${escucha} · modo ${presetFor(guild.id)}.`,
        ...ephemeral,
      });
      return;
    }

    case 'salir': {
      // Logged like /unirse: otherwise the only trace of a deliberate exit is a
      // "conexión: destroyed" that reads like a crash.
      console.log(`[voice] /salir en ${guild.name}`);
      bot.leave(guild);
      listener.reset();
      attached.delete(guild.id);
      await interaction.reply({ content: 'Salí del canal.', ...ephemeral });
      return;
    }

    case 'escuchar': {
      const modo = interaction.options.getString('modo', true) as ListenMode;
      listenModes.set(guild.id, modo);
      setGuild(guild.id, 'listen', modo);
      if (modo !== 'off') {
        const channel = interaction.member.voice.channel;
        if (bot.isConnected(guild) && channel) attachListener(guild, channel.id);
        if (!bot.isConnected(guild)) {
          await interaction.reply({ content: 'Primero usa `/unirse` para que entre al canal.', ...ephemeral });
          return;
        }
      }
      const detail =
        modo === 'off'
          ? 'Dejé de escuchar.'
          : modo === 'mencion'
            ? `Escucho solo cuando me nombran ("${characterOf(guild.id).triggers[0]}").`
            : 'Escucho a cualquiera que hable en el canal.';
      await interaction.reply({ content: detail, ...ephemeral });
      return;
    }

    case 'modo': {
      const elegido = interaction.options.getString('perfil', true);
      if (!isPreset(elegido)) {
        await interaction.reply({
          content: `Modos: ${Object.keys(PRESETS).join(', ')}.`,
          ...ephemeral,
        });
        return;
      }
      presets.set(guild.id, elegido);
      setGuild(guild.id, 'preset', elegido);
      await resolvePreset(elegido);
      // Pay the load now, while the person is still reading this reply, instead
      // of on the first turn after the switch (measured: 70,9 s of silence).
      void warmModel().catch((error: Error) =>
        console.warn(`[modo] no pude precalentar ${config.ollamaModel}: ${error.message}`),
      );
      await interaction.reply({
        content: `Modo **${elegido}**.\n${presetDescription(elegido)}`,
        ...ephemeral,
      });
      return;
    }

    case 'personaje': {
      const elegido = interaction.options.getString('nombre', true).toLowerCase();
      if (!isCharacter(elegido)) {
        await interaction.reply({
          content: `No existe el personaje \`${elegido}\`. Hay: ${Object.keys(CHARACTERS).join(', ')}.`,
          ...ephemeral,
        });
        return;
      }
      const character = characterFor(elegido);
      guildCharacters.set(guild.id, elegido);
      setGuild(guild.id, 'character', elegido);
      voices.delete(guild.id);
      setGuild(guild.id, 'voice', undefined);
      history.setSystem(character.persona);
      if (!presets.has(guild.id)) {
        presets.set(guild.id, character.preset);
        await resolvePreset(character.preset);
        void warmModel().catch(() => undefined);
      }
      await interaction.reply({
        content: `Ahora hablo como **${character.name}**, con la voz \`${character.voice}\`.`,
        ...ephemeral,
      });
      return;
    }

    case 'decir': {
      const texto = interaction.options.getString('texto', true);
      await interaction.deferReply(ephemeral);
      await bot.say(guild, texto, voiceFor(guild.id));
      await interaction.editReply({ content: 'Dicho.' });
      return;
    }

    case 'ia': {
      const pregunta = interaction.options.getString('pregunta', true);
      await interaction.deferReply();
      await resolvePreset(presetFor(guild.id));
      history.setSystem(characterOf(guild.id).persona);
      history.add(interaction.channelId, { role: 'user', content: pregunta });
      const answer = await chat(history.messages(interaction.channelId));
      if (!answer) throw new Error('El LLM devolvió una respuesta vacía.');
      history.add(interaction.channelId, { role: 'assistant', content: answer });
      await interaction.editReply({ content: answer.slice(0, 1900) });
      for (const sentence of toSentences(answer)) {
        await bot.say(guild, sentence, voiceFor(guild.id));
      }
      return;
    }

    case 'voz': {
      const perfil = interaction.options.getString('perfil', true).trim();
      voices.set(guild.id, perfil);
      setGuild(guild.id, 'voice', perfil);
      await interaction.reply({ content: `Voz de este servidor: \`${perfil}\`.`, ...ephemeral });
      return;
    }

    case 'recordar': {
      const nota = interaction.options.getString('nota', true).trim();
      addNote(guild.id, nota);
      const notes = guildState(guild.id).notes;
      await interaction.reply({
        content: `Lo recordaré: "${nota}".\nAhora recuerdo ${notes.length} cosa(s).`,
        ...ephemeral,
      });
      return;
    }

    case 'notas': {
      const notes = guildState(guild.id).notes;
      await interaction.reply({
        content: notes.length
          ? notes.map((note, index) => `${index + 1}. ${note}`).join('\n')
          : 'No recuerdo nada de este servidor todavía. Usa `/recordar` para dejarme una nota.',
        ...ephemeral,
      });
      return;
    }

    case 'olvidar': {
      history.reset(interaction.channelId);
      dropHistory(interaction.channelId);
      clearNotes(guild.id);
      await interaction.reply({
        content: 'Memoria de este canal y notas del servidor borradas.',
        ...ephemeral,
      });
      return;
    }

    case 'estado': {
      await interaction.deferReply(ephemeral);
      const lines: string[] = [];
      const character = characterOf(guild.id);
      try {
        const info = await health();
        lines.push(`VoiceStudio: **${info.status}** · device \`${info.device ?? '?'}\` · engine \`${info.engine ?? '-'}\``);
      } catch (error) {
        lines.push(`VoiceStudio: **caído** (${(error as Error).message})`);
      }
      try {
        const res = await fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(5000) });
        const data = (await res.json()) as { models?: Array<{ name: string }> };
        lines.push(
          `Ollama: **ok** · modelo \`${config.ollamaModel}\` · instalados: ${(data.models ?? []).map((m) => `\`${m.name}\``).join(', ') || 'ninguno'}`,
        );
      } catch (error) {
        lines.push(`Ollama: **caído** (${(error as Error).message})`);
      }
      lines.push(
        `Personaje: **${character.name}** · voz \`${voiceFor(guild.id)}\` · modo **${presetFor(guild.id)}** ` +
          `(step ${config.numStep}, ${config.ollamaShortSentences}/${config.ollamaMaxSentences} frases)`,
      );
      lines.push(`En canal: ${bot.isConnected(guild) ? 'sí' : 'no'} · escucha: \`${listenModes.get(guild.id) ?? 'off'}\``);
      await interaction.editReply({ content: lines.join('\n') });
      return;
    }

    default:
      await interaction.reply({ content: 'Comando desconocido.', ...ephemeral });
  }
}

client.once(Events.ClientReady, async (ready) => {
  await resolvePreset(presetFor(null));
  const character = characterOf(null);
  history.setSystem(character.persona);
  console.log(
    `[bot] ${ready.user.tag} conectado | personaje ${character.name} | voz \`${voiceFor(null)}\` | ` +
      `LLM \`${config.ollamaModel}\` | modo ${presetFor(null)}`,
  );
  // Warm the engines in the order that fits in 6 GB: the TTS takes its 2,9 GB
  // first, and only then does the LLM load — on the GPU only if it fits (the
  // 4B), on CPU otherwise (the 12B). In the reverse order, with the 12B half
  // loaded, the TTS took 131,9 s.
  void (async () => {
    const started = Date.now();
    try {
      // A previous process may still hold a model in VRAM: the TTS then loads in
      // 47 s instead of 3, and every later line pays for the swap. A model that
      // runs on CPU (`normal`/`calidad`) lives in RAM, so unloading it would only
      // force a needless reload of 8 GB from disk.
      const freed = config.ollamaNumGpu === 0 ? [] : await freeVram();
      if (freed.length > 0) console.log(`[bot] liberé VRAM: ${freed.join(', ')}`);
      await synthesize('Hola.');
      console.log(`[bot] TTS caliente en ${((Date.now() - started) / 1000).toFixed(1)} s`);
    } catch (error) {
      console.warn(
        `[bot] no pude precalentar el TTS: ${(error as Error).message} ` +
          '(si dice ECONNREFUSED, el backend de VoiceStudio no está corriendo)',
      );
    }
    try {
      await warmModel();
    } catch (error) {
      // Optional warm-up: on a 6 GB card the 12B sometimes refuses to load
      // while the TTS is settling. The first real turn loads it instead, so
      // this is a slow first reply, not a broken bot.
      console.warn(
        `[bot] no pude precalentar el LLM (se cargará en la primera respuesta): ${(error as Error).message}`,
      );
    }
    // Last, because Whisper is the cheapest load and nobody is waiting on it
    // yet: it stops the first sentence of the call from paying 7,5 s instead
    // of 0,9 s.
    try {
      await warmTranscriber();
      console.log('[bot] ASR caliente (Whisper listo para la primera frase)');
    } catch (error) {
      console.warn(`[bot] no pude precalentar el ASR: ${(error as Error).message}`);
    }
  })();
});

// The first audible line of a turn is what "fast" means to the listener.
bot.onFirstSound = (guildId) => {
  if (firstSoundMs.has(guildId)) return;
  const started = turnStartedAt.get(guildId);
  if (started) firstSoundMs.set(guildId, Date.now() - started);
};

// Split "sonido" in the turn log: first sentence (LLM) and first line (TTS).
// Without this a 29 s wait cannot be blamed on either engine.
bot.onLineRendered = (guildId, ms) => {
  if (!turnStartedAt.has(guildId) || firstRenderMs.has(guildId)) return;
  firstRenderMs.set(guildId, ms);
};

client.on(Events.InteractionCreate, (interaction) => {
  if (!interaction.isChatInputCommand()) return;
  void handle(interaction).catch(async (error: Error) => {
    console.error(`[bot] /${interaction.commandName}:`, error);
    const content = `Error: ${error.message.slice(0, 500)}`;
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
      else await interaction.reply({ content, ...ephemeral });
    } catch {
      /* interaction expired */
    }
  });
});

// A voice bot that dies is a bot that is not there. One uncaught stream error
// (EPIPE from a killed ffmpeg) took the process down and the only symptom in
// Discord was "La aplicación no ha respondido" — no error anywhere the user
// could see. These log and stay up; the connection is rebuilt on the next
// command, which is far better than going offline in every server at once.
process.on('uncaughtException', (error) => {
  console.error('[proceso] excepción no capturada:', error);
});
process.on('unhandledRejection', (reason) => {
  console.error('[proceso] promesa rechazada sin capturar:', reason);
});

process.on('SIGINT', () => {
  console.log('\n[bot] cerrando…');
  flushState();
  client.destroy();
  process.exit(0);
});

void client.login(config.discordToken);
