/**
 * Diagnóstico de "¿está todo listo para hablarle a Caine?".
 *
 *   bun run preflight            solo lo barato: backend, voz, Whisper, Ollama, Discord
 *   bun run preflight --tts      además sintetiza una frase (prueba la voz clonada)
 *   bun run preflight --llm      además calienta el 12B (tarda ~1 min en frío)
 *   bun run preflight --turno    un turno completo sin Discord: voz -> Whisper ->
 *                                modelo -> voz, con los mismos números del log
 *
 * Recorre exactamente las piezas que el bot usa en un turno, en el mismo orden:
 * VoiceStudio (salud, perfiles de voz, transcripción), Ollama y Discord. Cada
 * línea dice qué hacer si algo FALLA, sin leer código ni logs.
 */
import { config } from '../src/config';
import { characterFor, turnHint } from '../src/characters';
import { mentionsAny } from '../src/trigger';
import { pcmToWav, silentWav, transcribe } from '../src/listen';
import { health, synthesize } from '../src/voicestudio';
import { History, chatStream, replyBudget, warmModel } from '../src/ollama';
import { PRESETS, applyPreset, isPreset } from '../src/presets';

// The profile decides the engine: `normal` runs the 12B, `rapido` the 4B. Skip
// this and the diagnostic checks a model the bot will never load.
if (isPreset(config.preset)) applyPreset(config.preset);

const flag = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

let failures = 0;
let warnings = 0;

function ok(name: string, detail = ''): void {
  console.log(`  ok     ${name}${detail ? ` — ${detail}` : ''}`);
}

function warn(name: string, detail = ''): void {
  warnings += 1;
  console.log(`  AVISO  ${name}${detail ? ` — ${detail}` : ''}`);
}

function fail(name: string, detail = ''): void {
  failures += 1;
  console.log(`  FALLA  ${name}${detail ? ` — ${detail}` : ''}`);
}

function seconds(started: number): string {
  return `${((Date.now() - started) / 1000).toFixed(1)} s`;
}

async function checkVoiceStudio(): Promise<void> {
  console.log('VoiceStudio');
  const started = Date.now();
  try {
    const info = await health();
    ok('backend responde', `status ${String(info.status)} · ${String(info.device ?? '')} · ${seconds(started)}`);
  } catch (error) {
    const message = (error as Error).message;
    if (/ECONNREFUSED|Unable to connect|fetch failed|FAILED/i.test(message)) {
      fail('backend no responde', 'no está corriendo: ejecutá start-bot.ps1 (o start-backend.ps1)');
    } else if (/50[0-9]/.test(message)) {
      fail('backend todavía cargando', 'responde 503: esperá ~1 min y repetí');
    } else {
      fail('backend no responde', message);
    }
    return;
  }

  // The cloned voice is the whole point: a wrong profile id is a bot that talks
  // with someone else's voice, and nothing else in the chain complains. The
  // first call can be slow (the backend touches the database and the engines),
  // so it retries once with a longer budget instead of warning on a cold start.
  const listVoices = async (timeoutMs: number): Promise<Response> =>
    fetch(`${config.voiceStudioUrl}/v1/audio/voices`, { signal: AbortSignal.timeout(timeoutMs) });
  try {
    let res: Response;
    try {
      res = await listVoices(15_000);
    } catch {
      res = await listVoices(45_000);
    }
    const body = (await res.json()) as { voices?: Array<{ voice_id?: string; name?: string }> };
    const voices = body.voices ?? [];
    const wanted = config.voiceProfile.toLowerCase();
    const hit = voices.find(
      (voice) =>
        voice.voice_id?.toLowerCase() === wanted || voice.name?.toLowerCase() === wanted,
    );
    if (hit) {
      ok('perfil de voz', `${hit.name ?? hit.voice_id} (\`${config.voiceProfile}\`)`);
    } else {
      const names = voices
        .slice(0, 8)
        .map((voice) => voice.name ?? voice.voice_id)
        .filter(Boolean)
        .join(', ');
      fail(
        'perfil de voz no encontrado',
        `VOICE_PROFILE=\`${config.voiceProfile}\` no está en la lista (${names || 'vacía'})`,
      );
    }
  } catch (error) {
    warn('no pude listar los perfiles de voz', (error as Error).message.slice(0, 120));
  }

  // Whisper lives behind the same backend and used to fail silently: every
  // sentence ended in "sin texto reconocible" with nothing pointing here.
  const asrStart = Date.now();
  try {
    const text = await transcribe(silentWav());
    if (text) {
      warn('Whisper inventó texto con un clip en silencio', text.slice(0, 60));
    } else {
      ok('transcripción (Whisper)', `lista · ${seconds(asrStart)}`);
    }
  } catch (error) {
    fail('transcripción no funciona', (error as Error).message.slice(0, 160));
  }

  if (flag('tts') || flag('turno')) {
    const ttsStart = Date.now();
    try {
      const pcm = await synthesize('Hola, soy Caine.');
      const audio = pcm.length / (24_000 * 2);
      ok('síntesis de voz', `\`${config.voiceProfile}\` · ${audio.toFixed(1)} s de audio · ${seconds(ttsStart)}`);
    } catch (error) {
      fail('no pude sintetizar voz', (error as Error).message.slice(0, 160));
    }
  } else {
    warn('síntesis de voz sin probar', 'agregá --tts para sintetizar una frase de verdad');
  }
}

async function checkOllama(): Promise<void> {
  console.log('Ollama (el cerebro)');
  try {
    const res = await fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(8_000) });
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (body.models ?? []).map((model) => model.name ?? '');
    if (models.some((name) => name === config.ollamaModel || name.startsWith(`${config.ollamaModel}:`))) {
      ok('modelo disponible', `\`${config.ollamaModel}\``);
    } else {
      fail(
        'falta el modelo',
        `\`${config.ollamaModel}\` no está descargado: ejecutá \`ollama pull ${config.ollamaModel}\``,
      );
    }
  } catch (error) {
    fail(
      'Ollama no responde',
      `${(error as Error).message.slice(0, 100)} — abrí la app de Ollama (o \`ollama serve\`)`,
    );
    return;
  }

  if (flag('llm') || flag('turno')) {
    const llmStart = Date.now();
    try {
      await warmModel();
      ok('el modelo contesta', seconds(llmStart));
    } catch (error) {
      fail('el modelo no cargó', (error as Error).message.slice(0, 160));
    }
  } else {
    warn('el modelo sin probar', 'agregá --llm para cargarlo y medir (tarda ~1 min en frío)');
  }
}

/**
 * A whole turn without Discord: the cloned voice says a question, Whisper
 * transcribes it, the model answers, and the first sentence is synthesized.
 *
 * This is the only way to prove the chain end to end when nobody is in the
 * channel. It measures the same numbers the live log prints, `llm` and `tts1`,
 * and their sum is exactly what the person waits before hearing anything.
 */
async function checkTurn(): Promise<void> {
  console.log('Turno completo (sin Discord)');
  const question = 'Caine, ¿cómo estás hoy?';
  const character = characterFor(config.character);
  const presetHint = isPreset(config.preset) ? PRESETS[config.preset].hint : '';

  const asrStart = Date.now();
  let heard = '';
  try {
    const spoken = await synthesize(question);
    heard = await transcribe(pcmToWav(spoken, 24_000));
  } catch (error) {
    fail('no pude simular la frase', (error as Error).message.slice(0, 160));
    return;
  }
  const asrMs = Date.now() - asrStart;
  if (!heard) {
    fail('Whisper no entendió la voz sintetizada', `dije "${question}" y volvió vacío`);
    return;
  }
  const named = mentionsAny(heard, character.triggers);
  ok(
    'el oído entiende',
    `"${heard}" · ${(asrMs / 1000).toFixed(1)} s${named ? '' : ' · sin el nombre'}`,
  );

  const history = new History(12, character.persona);
  history.add('preflight', { role: 'user', content: heard });
  const llmStart = Date.now();
  let firstTokenMs = 0;
  let firstSentenceMs = 0;
  let firstSentence = '';
  let answer = '';
  try {
    answer = await chatStream(
      history.messages('preflight', turnHint(character, heard, presetHint)),
      {
        onFirstToken: (ms) => {
          firstTokenMs = ms;
        },
        onSentence: (sentence) => {
          if (firstSentence) return;
          firstSentence = sentence;
          firstSentenceMs = Date.now() - llmStart;
        },
      },
      replyBudget(heard),
    );
  } catch (error) {
    fail('el modelo no respondió', (error as Error).message.slice(0, 160));
    return;
  }
  if (!firstSentence) {
    fail('el modelo no dijo nada', answer ? `respondió sin frase: "${answer.slice(0, 60)}"` : 'respuesta vacía');
    return;
  }

  const ttsStart = Date.now();
  try {
    const pcm = await synthesize(firstSentence, config.voiceProfile);
    const ttsMs = Date.now() - ttsStart;
    const firstSound = firstSentenceMs + ttsMs;
    ok(
      'turno completo',
      `${(firstSound / 1000).toFixed(1)} s hasta el sonido (modelo ${(firstSentenceMs / 1000).toFixed(1)} s ` +
        `tras ${(firstTokenMs / 1000).toFixed(1)} s al primer token, voz ${(ttsMs / 1000).toFixed(1)} s, ` +
        `oído ${(asrMs / 1000).toFixed(1)} s) · ${(pcm.length / 48_000).toFixed(1)} s de audio`,
    );
    console.log(`         Caine: "${answer.slice(0, 140)}"`);
    if (firstSound > 15_000) {
      warn('el turno tarda más de 15 s', 'usá /modo rapido y mirá la VRAM con nvidia-smi');
    }
  } catch (error) {
    fail('no pude sintetizar la respuesta', (error as Error).message.slice(0, 160));
  }
}

async function checkDiscord(): Promise<void> {
  console.log('Discord');
  try {
    const res = await fetch('https://discord.com/api/v10/users/@me', {
      headers: { Authorization: `Bot ${config.discordToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      fail('el token no sirve', `Discord respondió ${res.status}: revisá DISCORD_TOKEN`);
      return;
    }
    const me = (await res.json()) as { username?: string; discriminator?: string };
    ok('token válido', `${me.username ?? 'bot'} (id ${config.clientId})`);
  } catch (error) {
    warn('no pude comprobar el token', (error as Error).message.slice(0, 120));
  }

  if (config.guildId) {
    // Registered commands are the other half of "the bot ignores me": the
    // process can be connected and still have no /unirse in the guild.
    try {
      const res = await fetch(
        `https://discord.com/api/v10/applications/${config.clientId}/guilds/${config.guildId}/commands`,
        {
          headers: { Authorization: `Bot ${config.discordToken}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
      const commands = res.ok
        ? ((await res.json()) as Array<{ name?: string }>)
        : [];
      if (commands.length > 0) {
        ok('comandos registrados', `${commands.length} en el servidor ${config.guildId}`);
      } else {
        warn(
          'sin comandos en ese servidor',
          `ejecutá \`bun run register --guild=${config.guildId}\``,
        );
      }
    } catch (error) {
      warn('no pude leer los comandos', (error as Error).message.slice(0, 120));
    }
  } else {
    warn(
      'sin DISCORD_GUILD_ID',
      'los comandos son globales y tardan hasta 1 h en aparecer; poné el id del servidor y corré `bun run register`',
    );
  }
}

async function main(): Promise<void> {
  console.log(
    `preflight — personaje ${characterFor(config.character).name} · modo ${config.preset} (${config.ollamaModel}) · voz \`${config.voiceProfile}\``,
  );
  // Each block catches its own errors: one dead service must not hide the
  // state of the others, which is the whole point of a diagnostic.
  await checkVoiceStudio();
  await checkOllama();
  if (flag('turno')) await checkTurn();
  await checkDiscord();

  console.log('');
  if (failures > 0) {
    console.log(`resultado: ${failures} problema(s) y ${warnings} aviso(s). Arriba está qué hacer.`);
    process.exit(1);
  }
  if (warnings > 0) {
    console.log(`resultado: listo, con ${warnings} aviso(s).`);
    return;
  }
  console.log('resultado: todo listo. Entrá a un canal de voz y escribí /unirse.');
}

void main();
