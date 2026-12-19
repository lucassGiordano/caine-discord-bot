import { spawn } from 'node:child_process';
import { EndBehaviorType, type VoiceConnection } from '@discordjs/voice';
import OpusScript from 'opusscript';
import { config } from './config';

const RATE = 48000;
const CHANNELS = 2;
const BYTES_PER_SECOND = RATE * CHANNELS * 2;

function decibels(ratio: number): string {
  return ratio <= 0 ? '-inf' : (20 * Math.log10(ratio)).toFixed(1);
}

/** RMS of a decoded frame in dBFS: the unit the barge-in gate counts in. */
export function frameRmsDb(pcm: Buffer): number {
  const samples = pcm.length >> 1;
  if (!samples) return -Infinity;
  let sumSquares = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * 2) / 32768;
    sumSquares += value * value;
  }
  const rms = Math.sqrt(sumSquares / samples);
  return rms <= 0 ? -Infinity : 20 * Math.log10(rms);
}

/** Milliseconds of a whole capture that sit above `thresholdDb`. */
export function speechMsAbove(pcm: Buffer, thresholdDb: number, frameMs = 20): number {
  const bytesPerFrame = Math.round((BYTES_PER_SECOND * frameMs) / 1000);
  let loud = 0;
  for (let offset = 0; offset + bytesPerFrame <= pcm.length; offset += bytesPerFrame) {
    if (frameRmsDb(pcm.subarray(offset, offset + bytesPerFrame)) >= thresholdDb) loud += frameMs;
  }
  return loud;
}

/**
 * Peak/RMS of the decoded PCM, and gain to speech level.
 *
 * A Discord capture often arrives 20-30 dB quiet (the client applies its own
 * input gain that the bot never sees). Whisper's Silero VAD treats that as
 * silence and drops the whole utterance — measured: "VAD filter removed
 * 00:04.892 of 00:04.900" for a phrase the user really said.
 */
export function levelPcm(pcm: Buffer): {
  pcm: Buffer;
  peak: string;
  rms: string;
  peakDb: number;
  rmsDb: number;
  gainDb: number;
} {
  const samples = pcm.length >> 1;
  if (!samples) return { pcm, peak: '-inf', rms: '-inf', peakDb: -Infinity, rmsDb: -Infinity, gainDb: 0 };

  let peak = 0;
  let sumSquares = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * 2) / 32768;
    const magnitude = Math.abs(value);
    if (magnitude > peak) peak = magnitude;
    sumSquares += value * value;
  }
  const rms = Math.sqrt(sumSquares / samples);
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const rmsDb = rms > 0 ? 20 * Math.log10(rms) : -Infinity;

  // Aim at -3 dBFS peak; never boost hiss beyond 20 dB.
  const gainDb = peak > 0.0005 ? Math.min(20, 20 * Math.log10(0.7 / peak)) : 0;
  if (gainDb <= 0.5) return { pcm, peak: decibels(peak), rms: decibels(rms), peakDb, rmsDb, gainDb: 0 };

  const factor = 10 ** (gainDb / 20);
  const boosted = Buffer.alloc(pcm.length);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i * 2) * factor)));
    boosted.writeInt16LE(value, i * 2);
  }
  return { pcm: boosted, peak: decibels(peak), rms: decibels(rms), peakDb, rmsDb, gainDb };
}

/**
 * True when the capture is so quiet that Whisper has nothing to transcribe.
 *
 * Live call, 2026-11-18: five clips at peak −51 to −61 dB (rms −70 to −89 dB)
 * were sent to the ASR one after another. Each paid 30-65 s of backend queue and
 * came back "sin texto reconocible" — the person was waiting a minute for
 * nothing. The clip that really had a voice peaked at −17 dB.
 *
 * Boosting does not help: `levelPcm` already adds up to +20 dB and the result is
 * still below the noise floor. Saying "your mic is too low" is the honest answer,
 * and it costs nothing.
 */
export function isTooQuiet(peakDb: number): boolean {
  return peakDb < config.minCaptureDb;
}

/** Discord hands us raw Opus packets; resample to the 16 kHz mono WAV the backend wants. */
function toWav(pcm: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn(config.ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 's16le',
      '-ar', String(RATE),
      '-ac', String(CHANNELS),
      '-i', 'pipe:0',
      '-ar', '16000',
      '-ac', '1',
      '-f', 'wav',
      'pipe:1',
    ]);
    const chunks: Buffer[] = [];
    ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.on('error', reject);
    ffmpeg.on('close', (code) =>
      code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg salió con ${code}`)),
    );
    ffmpeg.stdin.end(pcm);
  });
}

/** Comparison key: lowercase, no accents, no punctuation, single spaces. */
function flat(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9ñ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * True when the transcript is Whisper echoing the biasing `prompt` instead of
 * something a person said.
 *
 * Exact equality is not enough: with STT_PROMPT="Charla con CAINE." a clip with
 * no speech came back as "Bienvenidos a Charla con caine." and the bot answered
 * it. Measured in a live call, that line started a whole turn.
 *
 * Containment is the honest test, but only when the match covers a real phrase:
 * someone saying just "Caine" must still get through, and "charla conmigo" is
 * not an echo of "charla con caine" because the words are not contiguous.
 */
export function isPromptEcho(text: string, prompt: string): boolean {
  const heard = flat(text);
  const bias = flat(prompt);
  if (!heard || !bias) return false;
  if (heard === bias) return true;
  const biasWords = bias.split(' ').filter(Boolean);
  if (biasWords.length < 3) return false;
  // Whisper adds a lead-in or repeats only a fragment of the prompt.
  if (heard.includes(bias)) return true;
  const heardWords = heard.split(' ').filter(Boolean);
  return heardWords.length >= 3 && bias.includes(heard);
}

/** POST /v1/audio/transcriptions (OpenAI-compatible). */
export async function transcribe(wav: Buffer): Promise<string> {
  const form = new FormData();
  form.set('file', new Blob([wav], { type: 'audio/wav' }), 'utterance.wav');
  form.set('model', config.sttModel);
  form.set('language', config.sttLanguage);
  form.set('prompt', config.sttPrompt);
  form.set('response_format', 'json');

  const headers: Record<string, string> = {};
  if (config.voiceStudioKey) headers.Authorization = `Bearer ${config.voiceStudioKey}`;

  // The backend refuses the connection for the first seconds after a restart
  // and answers 503 while Whisper is still loading. Retrying costs a second;
  // dropping the sentence costs the whole reply the person was waiting for.
  const post = async (): Promise<Response> => {
    const response = await fetch(`${config.voiceStudioUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(180_000),
    });
    if (response.status === 503) {
      await response.body?.cancel();
      throw new Error('STT 503: VoiceStudio todavía está cargando el modelo');
    }
    return response;
  };

  let res: Response | null = null;
  let lastError: Error | null = null;
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      res = await post();
      break;
    } catch (error) {
      lastError = error as Error;
      if (tries < 2) await new Promise((resolve) => setTimeout(resolve, 800 * (tries + 1)));
    }
  }
  if (!res) throw lastError ?? new Error('STT no respondió');
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    if (body.includes('asr_model_missing')) {
      throw new Error('No hay modelo de transcripción instalado: instala Whisper (faster-whisper) en VoiceStudio → Modelos.');
    }
    throw new Error(`STT ${res.status}: ${body}`);
  }
  const data = (await res.json()) as { text?: string };
  const text = (data.text ?? '').trim();

  // With a biased `prompt`, Whisper echoes it whenever the clip holds no
  // speech. That echo is not something the user said.
  if (isPromptEcho(text, config.sttPrompt)) return '';

  // Noise and room rumble make Whisper emit the stock phrases it learned from
  // YouTube subtitles. Left alone, those become Caine's lines: the log filled
  // with answers to a "¡Suscríbete!" that nobody said.
  const STOCK = [
    /suscr[ií]/,
    /gracias por ver/,
    /amara\s*org/,
    /subt[ií]tulos (realizados|por|hechos)/,
    /dale like/,
    /no olvides (darle|dejar|compartir)/,
    /campana de notificaciones/,
    /^(m[uú]sica|aplausos|risas|silencio)[\s.!¡]*$/,
    /^[\s.!¡?¿]*$/,
  ];
  if (STOCK.some((pattern) => pattern.test(flat(text)))) return '';
  return text;
}

/** Wrap raw 16-bit mono PCM into a WAV container of any sample rate. */
export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const wav = Buffer.alloc(44 + pcm.length);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + pcm.length, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16); // fmt chunk size
  wav.writeUInt16LE(1, 20); // PCM
  wav.writeUInt16LE(1, 22); // mono
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28); // byte rate
  wav.writeUInt16LE(2, 32); // block align
  wav.writeUInt16LE(16, 34); // bits per sample
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(pcm.length, 40);
  pcm.copy(wav, 44);
  return wav;
}

/** A valid 16 kHz mono PCM WAV of silence: all a warm-up needs, nothing else. */
export function silentWav(seconds = 1, sampleRate = 16_000): Buffer {
  return pcmToWav(Buffer.alloc(Math.round(seconds * sampleRate) * 2), sampleRate);
}

/**
 * Load Whisper before the first person speaks. Measured on this box: the first
 * transcription after a backend restart took 7,5 s and the later ones 0,9 s, so
 * the 6,6 s difference landed on whoever said "Caine" first. The backend ignores
 * a silent clip and answers an empty transcript.
 */
export async function warmTranscriber(): Promise<void> {
  await transcribe(silentWav());
}

export type UtteranceTimings = { asrMs: number; audioSeconds: number };
export type OnUtterance = (userId: string, text: string, timings: UtteranceTimings) => void;

/**
 * Per-user utterance capture: subscribe on speaking start, decode Opus as it
 * arrives, and close the utterance after 800 ms of silence.
 */
export class Listener {
  private readonly active = new Set<string>();
  private readonly ignore: Set<string>;
  /** Last time the "mic too low" hint was printed, so a quiet room logs once. */
  private lastQuietAt = 0;

  constructor(ignoreIds: string[] = []) {
    this.ignore = new Set(ignoreIds);
  }

  attach(
    connection: VoiceConnection,
    onUtterance: OnUtterance,
    onError: (error: Error) => void,
    /** Someone started talking loud enough to stop the answer; carries how
     *  much speech it took, so the gate can be tuned from the log. */
    onSpeechStart?: (userId: string, loudMs: number) => void,
  ): void {
    const receiver = connection.receiver;
    receiver.speaking.on('start', (userId) => {
      if (this.ignore.has(userId) || this.active.has(userId)) return;
      this.active.add(userId);
      const started = Date.now();
      // Barge-in is decided on the audio, not on Discord's speaking flag: that
      // flag trips on a door, a breath or a -50 dB hiss, and each of those was
      // cutting a sentence in half. Only sustained speech counts.
      let loudMs = 0;
      let barged = false;

      const decoder = new OpusScript(RATE, CHANNELS);
      const chunks: Buffer[] = [];
      let packets = 0;
      const stream = receiver.subscribe(userId, {
        // AfterInactivity waits for silence in the *packets*; AfterSilence
        // follows Discord's speaking flag, which flaps mid-sentence and was
        // cutting every phrase into 1-2 s fragments (mostly unreadable).
        // 1,5 s: a breathing pause must not split the sentence in two.
        end: { behavior: EndBehaviorType.AfterInactivity, duration: config.utteranceSilenceMs },
      });

      stream.on('data', (packet: Buffer) => {
        packets += 1;
        try {
          const decoded = decoder.decode(packet);
          chunks.push(decoded);
          if (!barged && onSpeechStart && frameRmsDb(decoded) >= config.bargeInRmsDb) {
            loudMs += (decoded.length / BYTES_PER_SECOND) * 1000;
            if (loudMs >= config.bargeInMs) {
              barged = true;
              onSpeechStart(userId, Math.round(loudMs));
            }
          }
        } catch (error) {
          if (packets < 3) {
            console.warn(`[listen] paquete Opus ilegible de ${userId}: ${(error as Error).message}`);
          }
        }
      });
      stream.once('error', (error: Error) => {
        console.warn(`[listen] stream de ${userId} con error: ${error.message}`);
        this.active.delete(userId);
        decoder.delete();
      });
      stream.once('end', () => {
        this.active.delete(userId);
        decoder.delete();
        const raw = Buffer.concat(chunks);
        const seconds = raw.length / BYTES_PER_SECOND;
        const { pcm, peak, rms, peakDb, gainDb } = levelPcm(raw);
        console.log(
          `[listen] frase de ${userId}: ${packets} paquetes Opus en ${((Date.now() - started) / 1000).toFixed(1)} s ` +
            `(${seconds.toFixed(2)} s de audio | pico ${peak} dB | rms ${rms} dB` +
            `${gainDb > 0.5 ? ` | +${gainDb.toFixed(0)} dB` : ''})`,
        );
        if (seconds < config.minUtteranceSeconds) {
          console.log(`[listen] audio de ${seconds.toFixed(2)} s: demasiado corto, lo descarto`);
          return;
        }
        if (isTooQuiet(peakDb)) {
          // Do not pay 30-65 s of ASR for a clip that cannot contain words. The
          // hint is repeated at most every 30 s: in the live log five clips in a
          // row were silent, and five identical paragraphs explain nothing more.
          const now = Date.now();
          if (now - this.lastQuietAt > 30_000) {
            this.lastQuietAt = now;
            console.log(
              `[listen] audio muy bajo (pico ${peak} dB): no lo mando a Whisper. ` +
                'Subí el micrófono en Discord (Ajustes > Voz y vídeo > Volumen de entrada).',
            );
          }
          return;
        }
        void (async () => {
          try {
            const asrStart = Date.now();
            const text = await transcribe(await toWav(pcm));
            const asrMs = Date.now() - asrStart;
            if (!text) {
              // Silence or noise: say so, otherwise the bot "not hearing" is
              // indistinguishable from a broken pipeline.
              console.log(`[listen] ${seconds.toFixed(2)} s de audio sin texto reconocible`);
              return;
            }
            onUtterance(userId, text, { asrMs, audioSeconds: seconds });
          } catch (error) {
            onError(error as Error);
          }
        })();
      });
    });
  }

  /** Drop in-flight utterances (used when leaving the channel). */
  reset(): void {
    this.active.clear();
  }
}
