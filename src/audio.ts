import { spawn } from 'node:child_process';
import { Readable } from 'node:stream';
import ffmpegPath from 'ffmpeg-static';
import {
  AudioPlayerStatus,
  StreamType,
  createAudioPlayer,
  createAudioResource,
  getVoiceConnection,
  joinVoiceChannel,
  type AudioPlayer,
  type VoiceConnection,
} from '@discordjs/voice';
import type { Guild, VoiceBasedChannel } from 'discord.js';
import { config } from './config';
import { synthesize } from './voicestudio';

const FFMPEG = ffmpegPath || 'ffmpeg';

/**
 * Bring a synthesized line to a fixed loudness, then keep the peak under the
 * ceiling.
 *
 * The backend returns whatever the sampler produced: in the channel log one
 * sentence peaked at 0.0 dBFS (clipping) and the next at -20 dB RMS, so the
 * listener had to touch the volume between sentences. Speech is normalized per
 * line on purpose — a cloned voice is consistent in timbre, not in level.
 */
export function normalize(pcm: Buffer): Buffer {
  const samples = pcm.length >> 1;
  if (!samples) return pcm;

  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples; i += 1) {
    const value = pcm.readInt16LE(i * 2) / 32768;
    sumSquares += value * value;
    const magnitude = Math.abs(value);
    if (magnitude > peak) peak = magnitude;
  }
  const rms = Math.sqrt(sumSquares / samples);
  if (rms < 1e-4 || peak < 1e-4) return pcm;

  const targetRms = 10 ** (config.speechRmsDb / 20);
  // Never more than +12 dB (that would lift the noise floor of the sampler) and
  // never less than -12 dB (a line that is quiet because it is a whisper still
  // has to be heard).
  const gain = Math.min(4, Math.max(0.25, targetRms / rms));
  // Whatever the gain did, the peak may not pass the ceiling.
  const ceiling = 10 ** (config.peakCeilingDb / 20);
  const limiter = peak * gain > ceiling ? ceiling / (peak * gain) : 1;
  const factor = gain * limiter;
  if (Math.abs(factor - 1) < 0.02) return pcm;

  const out = Buffer.alloc(pcm.length);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.max(-32768, Math.min(32767, Math.round(pcm.readInt16LE(i * 2) * factor)));
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

/** 24 kHz s16le mono (VoiceStudio) -> 48 kHz s16le stereo (Discord). */
function transcode(pcm: Buffer): Readable {
  const ffmpeg = spawn(
    FFMPEG,
    [
      '-hide_banner',
      '-loglevel', 'error',
      '-f', 's16le',
      '-ar', '24000',
      '-ac', '1',
      '-i', 'pipe:0',
      '-f', 's16le',
      '-ar', '48000',
      '-ac', '2',
      'pipe:1',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  // Stopping playback (barge-in, /salir, a new answer) closes ffmpeg's pipes
  // mid-stream, and ffmpeg then prints two or three "Invalid argument" lines
  // that look like failures but are just the teardown. In error.log they buried
  // the real ones, so the known teardown messages are dropped.
  const TEARDOWN =
    /Error (closing file|writing trailer|muxing a packet|submitting a packet to the muxer)/;
  ffmpeg.stderr.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim() || TEARDOWN.test(line)) continue;
      process.stderr.write(`[ffmpeg] ${line}\n`);
    }
  });
  // A line can stop mid-playback (barge-in, /salir, a new answer): ffmpeg dies,
  // its stdin closes and the write that was already in flight throws EPIPE. In
  // Bun that surfaces as an uncaught exception and takes the whole bot down —
  // measured in the "shits" server: one interrupted sentence, both servers
  // offline. The source is destroyed as soon as ffmpeg's stdout closes, and the
  // dead pipe gets listeners so a late write is a no-op instead of a crash.
  ffmpeg.on('error', (error: Error) => process.stderr.write(`[ffmpeg] ${error.message}\n`));
  ffmpeg.stdin.on('error', () => undefined);
  const source = Readable.from(pcm);
  source.on('error', () => undefined);
  source.pipe(ffmpeg.stdin);
  ffmpeg.stdout.once('close', () => source.destroy());
  return ffmpeg.stdout;
}

interface Line {
  text: string;
  voice?: string;
  generation: number;
  pcm?: Buffer;
  /** Resolves when synthesis for this line finished, whatever the outcome. */
  finished: Promise<void>;
  settle: () => void;
}

interface Session {
  connection: VoiceConnection;
  player: AudioPlayer;
  guildId: string;
  generation: number;
  /** Sentences waiting to be spoken, in model order. */
  pending: Line[];
  /** Serial synthesis chain: one TTS call at a time, ahead of playback. */
  synthesis: Promise<void>;
  pump?: Promise<void>;
}

function makeLine(text: string, voice: string | undefined, generation: number): Line {
  let settle: () => void = () => undefined;
  const finished = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { text, voice, generation, finished, settle };
}

export class VoiceBot {
  private readonly sessions = new Map<string, Session>();

  /** Fires the first time a line of this guild actually reaches the speaker. */
  onFirstSound?: (guildId: string) => void;
  /**
   * Fires after each line is synthesized, with how long the TTS took. The turn
   * log uses the first one: "sonido" is first sentence + first line of audio, and
   * without that number a 29 s wait cannot be split between the two engines.
   */
  onLineRendered?: (guildId: string, ms: number) => void;

  join(channel: VoiceBasedChannel): VoiceConnection {
    const existing = this.sessions.get(channel.guild.id)?.connection;
    if (existing && existing.joinConfig.channelId === channel.id) {
      console.log(`[voice] ya estoy en ${channel.name} (estado ${existing.state.status})`);
      return existing;
    }

    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      // Receiving needs the bot to be "undeafened"; it still never plays what it hears.
      selfDeaf: false,
      selfMute: false,
    });
    // A connection that never reaches `ready` accepts resources silently: the
    // player buffers forever and every later line queues behind it.
    connection.on('stateChange', (_, next) => console.log(`[voice] conexión: ${next.status}`));
    connection.on('error', (error: Error) => console.error('[voice] error de conexión:', error.message));

    const player = createAudioPlayer();
    const subscription = connection.subscribe(player);
    if (!subscription) console.error('[voice] no pude suscribir el reproductor a la conexión');
    console.log(`[voice] reproductor suscripto en ${channel.name}`);
    this.sessions.set(channel.guild.id, {
      connection,
      player,
      guildId: channel.guild.id,
      generation: 0,
      pending: [],
      synthesis: Promise.resolve(),
    });
    return connection;
  }

  /** True while a line is buffering or playing: the moment to yield on barge-in. */
  isSpeaking(guild: Guild): boolean {
    const status = this.sessions.get(guild.id)?.player.state.status;
    return status === AudioPlayerStatus.Playing || status === AudioPlayerStatus.Buffering;
  }

  isConnected(guild: Guild): boolean {
    return Boolean(this.sessions.get(guild.id) || getVoiceConnection(guild.id));
  }

  connectionFor(guild: Guild): VoiceConnection | undefined {
    return this.sessions.get(guild.id)?.connection ?? getVoiceConnection(guild.id) ?? undefined;
  }

  leave(guild: Guild): void {
    const session = this.sessions.get(guild.id);
    session?.player.stop(true);
    this.sessions.delete(guild.id);
    getVoiceConnection(guild.id)?.destroy();
  }

  stop(guild: Guild): void {
    const session = this.sessions.get(guild.id);
    if (!session) return;
    session.generation += 1;
    session.pending = [];
    session.player.stop(true);
  }

  /**
   * Queue a line. Playback stays serialized (one speaker, one GPU) but each
   * line is synthesised while the previous one is still playing, so a six
   * sentence answer does not pay six full TTS waits in a row.
   */
  say(guild: Guild, text: string, voice?: string): Promise<void> {
    const session = this.sessions.get(guild.id);
    if (!session) throw new Error('El bot no está en un canal de voz. Usa /unirse primero.');

    const line = makeLine(text, voice, session.generation);
    session.pending.push(line);
    if (session.pending.length > 1) {
      console.log(`[voice] en cola: ${session.pending.length} frases pendientes`);
    }

    // Chain this line onto the synthesis queue right away: it renders while the
    // previous line is still playing, so playback never waits for the GPU.
    session.synthesis = session.synthesis.then(() => this.render(session, line));
    return this.pump(session);
  }

  private pump(session: Session): Promise<void> {
    if (!session.pump) {
      session.pump = this.drain(session).finally(() => {
        session.pump = undefined;
        // A line queued while the loop was finishing would otherwise sit there
        // until the next reply.
        if (session.pending.length > 0) void this.pump(session);
      });
    }
    return session.pump;
  }

  private async drain(session: Session): Promise<void> {
    while (session.pending.length > 0) {
      const line = session.pending.shift() as Line;
      if (line.generation !== session.generation) continue;

      await line.finished;
      if (line.generation !== session.generation || !line.pcm) continue;

      try {
        await this.play(session, line);
      } catch (error) {
        console.error('[voice] fallo al hablar:', (error as Error).message);
      }
    }
  }

  /** Runs inside `session.synthesis`, so only one TTS call is in flight. */
  private async render(session: Session, line: Line): Promise<void> {
    try {
      if (line.generation !== session.generation) return;
      const ttsStart = Date.now();
      console.log(`[voice] TTS (${line.text.length} chars): "${line.text.slice(0, 60)}"`);
      const pcm = await synthesize(line.text, line.voice);
      const ttsMs = Date.now() - ttsStart;
      console.log(`[voice] TTS listo en ${(ttsMs / 1000).toFixed(1)} s | ${(pcm.length / 48000).toFixed(2)} s de audio`);
      line.pcm = normalize(pcm);
      this.onLineRendered?.(session.guildId, ttsMs);
    } catch (error) {
      console.error('[voice] fallo el TTS:', (error as Error).message);
    } finally {
      line.settle();
    }
  }

  private async play(session: Session, line: Line): Promise<void> {
    const { generation } = line;
    if (generation !== session.generation || !line.pcm) return;

    console.log(`[voice] conexión antes de reproducir: ${session.connection.state.status}`);
    const resource = createAudioResource(transcode(line.pcm), { inputType: StreamType.Raw });
    let reported = false;

    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        session.player.off(AudioPlayerStatus.Idle, done);
        session.player.off('error', failed);
        session.player.off('stateChange', onChange);
        clearTimeout(watchdog);
      };
      const done = () => {
        cleanup();
        console.log('[voice] reproducción terminada');
        resolve();
      };
      const failed = (error: Error) => {
        cleanup();
        reject(error);
      };
      const onChange = (_old: unknown, next: { status: string; resource?: unknown }) => {
        console.log(`[voice] reproductor: ${next.status}`);
        if (!reported && next.status === 'playing') {
          reported = true;
          this.onFirstSound?.(session.guildId);
        }
      };
      // A player that never starts (connection not ready, dropped DAVE session)
      // would otherwise hold the queue and the `busy` flag forever.
      const watchdog = setTimeout(() => {
        cleanup();
        session.player.stop(true);
        reject(new Error(`la reproducción no terminó en 60 s (conexión ${session.connection.state.status})`));
      }, 60_000);

      session.player.once(AudioPlayerStatus.Idle, done);
      session.player.once('error', failed);
      session.player.on('stateChange', onChange);
      session.player.play(resource);
    });
  }
}
