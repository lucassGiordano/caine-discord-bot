import ffmpegPath from 'ffmpeg-static';
import { PERSONA } from './persona';

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Falta la variable de entorno ${name} (revisa .env)`);
  return value;
}

export const config = {
  discordToken: required('DISCORD_TOKEN'),
  clientId: required('DISCORD_CLIENT_ID'),
  guildId: process.env.DISCORD_GUILD_ID?.trim() || null,

  voiceStudioUrl: (process.env.VOICESTUDIO_URL || 'http://127.0.0.1:3900').replace(/\/+$/, ''),
  voiceStudioKey: process.env.OMNIVOICE_API_KEY?.trim() || null,
  ttsModel: process.env.TTS_MODEL?.trim() || 'omnivoice',
  voiceProfile: process.env.VOICE_PROFILE?.trim() || 'CAINE',
  // Character sheet the bot speaks with (src/characters.ts) and the
  // latency/quality profile it starts with (src/presets.ts). Both are also
  // switchable per guild with /personaje and /modo.
  character: process.env.VOICE_CHARACTER?.trim().toLowerCase() || 'caine',
  // `rapido` by default: on this 6 GB card the 12B has to live on CPU, where
  // re-reading its 320-token character sheet costs ~13 s per turn whatever the
  // answer is (measured 2026-11-18). `normal` is one `/modo` away when depth
  // matters more than the wait.
  preset: process.env.VOICE_PRESET?.trim().toLowerCase() || 'rapido',
  speed: Number(process.env.TTS_SPEED || '1'),
  // Diffusion steps. Measured on a 6 GB card for a 2 s line: 8 → 2,76 s,
  // 6 → 1,89 s, 4 → 1,36 s (rougher audio). 6 is the speed/quality midpoint.
  numStep: Number(process.env.TTS_NUM_STEP || '6'),
  // Fixed sampling seed: without it every line re-rolls the timbre and the
  // cloned voice changes between sentences of the same reply.
  seed: Number(process.env.TTS_SEED || '1234'),
  // Classifier-free guidance: higher keeps every line closer to the cloned
  // reference (a steadier voice) at the cost of flatter delivery.
  guidance: Number(process.env.TTS_GUIDANCE || '2'),

  ollamaUrl: (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, ''),
  ollamaModel: process.env.OLLAMA_MODEL?.trim() || 'qwen3.5:4b',  // 0.7 was picked by ear; 0.8 invented words, 0.6 flattened the humour. A
  // preset can move it, nothing else should.
  ollamaTemperature: Number(process.env.OLLAMA_TEMPERATURE || '0.7'),
  // Context window. Every token here is CPU time on prefill; 2048 still holds
  // an 8-turn history plus the character sheet.
  ollamaNumCtx: Number(process.env.OLLAMA_NUM_CTX || '2048'),
  // A 4B tends to fall back on its own stock phrases ("el show", "superestrella")
  // and on fragments of the prompt it just read. A slightly higher repetition
  // penalty is the cheapest brake: measured with bench/run.ts, it cuts the
  // recitation without touching the answer length.
  ollamaRepeatPenalty: Number(process.env.OLLAMA_REPEAT_PENALTY || '1.15'),
  ollamaTopP: Number(process.env.OLLAMA_TOP_P || '0.9'),
  // Layers of the LLM that live in VRAM. Measured on the 6 GB card with the
  // TTS warmed up (bench/vram.ts: TTS = 2,9 GB, ~2 GB free): 0 layers put the
  // first sound at 5,9 s; 16 layers put it at 3,9 s; 20 started evicting the
  // TTS and got slower again. Default stays 0 so a smaller card still works.
  ollamaNumGpu: Number(process.env.OLLAMA_NUM_GPU ?? '0'),
  // What .env asked for. A preset may point at a different engine (`calidad`
  // uses the 12B) and switching back has to return to this, not to whatever the
  // last preset wrote. An explicit OLLAMA_MODEL disables the per-preset engine.
  baseModel: process.env.OLLAMA_MODEL?.trim() || 'qwen3.5:4b',
  baseModelExplicit: Boolean(process.env.OLLAMA_MODEL?.trim()),
  baseNumGpu: Number(process.env.OLLAMA_NUM_GPU ?? '0'),
  // Ceiling for one spoken turn. Short answers stop on their own; the budget is
  // there so a story told on request is not cut mid-idea (a 20-word reply is
  // ~30 tokens, a 6-sentence story ~200).
  ollamaMaxTokens: Number(process.env.OLLAMA_MAX_TOKENS || '300'),
  // Safety net for a rambling answer: 8 sentences ≈ 40 s of speech.
  ollamaMaxSentences: Number(process.env.OLLAMA_MAX_SENTENCES || '8'),
  // Everyday replies stop here even when the model wants to keep going: three
  // sentences are ~10 s of speech, the most a caller waits before talking back.
  ollamaShortSentences: Number(process.env.OLLAMA_SHORT_SENTENCES || '3'),

  // Loudness target for the synthesized line, and the ceiling the limiter
  // leaves for the peak. Without it one sentence arrives at -8 dBFS RMS and the
  // next one at -20: the listener reaches for the volume knob mid-answer.
  speechRmsDb: Number(process.env.SPEECH_RMS_DB || '-18'),
  peakCeilingDb: Number(process.env.PEAK_CEILING_DB || '-1'),

  ffmpegPath: ffmpegPath || 'ffmpeg',
  // Speech-to-text for the listening mode (OpenAI-compatible endpoint).
  sttModel: process.env.STT_MODEL?.trim() || 'whisper-1',
  sttLanguage: process.env.STT_LANGUAGE?.trim() || 'es',
  // initial_prompt for Whisper: biases the decoder towards the name, so the
  // transcript says "Caine" instead of "Kane"/"Cain" and the mentions match.
  sttPrompt: process.env.STT_PROMPT?.trim() || `Charla con ${(process.env.TRIGGER_WORD?.trim() || 'CAINE')}.`,
  minUtteranceSeconds: Number(process.env.MIN_UTTERANCE_SECONDS || '0.5'),
  // Peak below which a clip is not worth transcribing. Live log: clips at
  // -51 to -61 dB peak cost 30-65 s of ASR each and returned nothing, while the
  // one that carried a voice peaked at -17 dB. -40 dB leaves a wide margin.
  minCaptureDb: Number(process.env.MIN_CAPTURE_DB || '-40'),
  // Silence that closes an utterance. Shorter = faster reply, but a breathing
  // pause splitting the sentence costs far more than the saved 0,5 s.
  utteranceSilenceMs: Number(process.env.UTTERANCE_SILENCE_MS || '1200'),
  // Barge-in gate: how much real speech stops Caine mid-answer. Discord's
  // speaking flag trips on a breath, a door or a -50 dB hiss, and every one of
  // those was cutting him; the log that motivated this gate had 17 false
  // triggers between -45 and -68 dB RMS. Measured speech in the same channel
  // sits at -32 to -22 dB, so the gate counts milliseconds above -38 dB.
  bargeInMs: Number(process.env.BARGE_IN_MS || '700'),
  bargeInRmsDb: Number(process.env.BARGE_IN_RMS_DB || '-38'),
  triggerWord: (process.env.TRIGGER_WORD?.trim() || 'caine').toLowerCase(),

  systemPrompt: process.env.SYSTEM_PROMPT?.trim() || PERSONA,
  // What survives a restart: guild settings, notes and the last turns.
  statePath: process.env.STATE_FILE?.trim() || 'data/state.json',
};

export type Config = typeof config;
