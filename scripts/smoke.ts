/**
 * Deterministic checks with no network, no Discord and no model: the parts that
 * broke silently before and that nobody notices until a call goes wrong.
 *
 *   bun run smoke
 *
 * Covers:
 *  - state persistence: notes and history survive a "restart" (write + reload)
 *  - turnHint: the lore only enters the prompt when the person asks about the
 *    world; notes and the preset nudge always do
 *  - presets and characters: every named entry is reachable and consistent
 */
import { rmSync } from 'node:fs';
import { config } from '../src/config';
import { CHARACTERS, characterFor, isCharacter, turnHint } from '../src/characters';
import { History, replyBudget } from '../src/ollama';
import { PRESETS, applyPreset, isPreset } from '../src/presets';
import { checkFlags } from '../bench/prompts';
import {
  addNote,
  clearNotes,
  dropHistory,
  flushState,
  guildState,
  historySnapshot,
  loadState,
  saveHistory,
  setGuild,
} from '../src/state';

let failures = 0;
function check(name: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  ok   ${name}`);
    return;
  }
  failures += 1;
  console.log(`  FALLA ${name}${detail ? ` — ${detail}` : ''}`);
}

// A throwaway file so the check never touches the real data/state.json. The
// path is read when load/save run, not when the module is imported.
config.statePath = 'data/smoke-state.json';
rmSync(config.statePath, { force: true });

const GUILD = 'smoke-guild';
const CHANNEL = 'smoke-channel';

console.log('estado');
loadState();
setGuild(GUILD, 'preset', 'calidad');
setGuild(GUILD, 'character', 'caine');
addNote(GUILD, 'a Aaron le gusta el pistacho');
addNote(GUILD, 'el servidor se llama Circo');
saveHistory(CHANNEL, [{ role: 'user', content: 'hola' }]);
flushState();

// "Restart": the module-level cache is not reloaded from disk by itself, but
// loadState() is exactly what the process does at boot, so re-reading the file
// is the honest test.
const saved = JSON.parse(await Bun.file(config.statePath).text()) as {
  guilds: Record<string, { preset?: string; character?: string; notes: string[] }>;
  history: Record<string, Array<{ role: string; content: string }>>;
};
check('el preset sobrevive', saved.guilds[GUILD]?.preset === 'calidad');
check('el personaje sobrevive', saved.guilds[GUILD]?.character === 'caine');
check('las notas sobreviven', saved.guilds[GUILD]?.notes?.length === 2, JSON.stringify(saved.guilds[GUILD]?.notes));
check('el historial sobrevive', saved.history[CHANNEL]?.length === 1, JSON.stringify(saved.history[CHANNEL]));

loadState();
check('loadState relee las notas', guildState(GUILD).notes.length === 2);
check('loadState relee el historial', (historySnapshot()[CHANNEL] ?? []).length === 1);

// The same notes and turns feed the prompt after a restart.
const history = new History(8);
history.restore(CHANNEL, historySnapshot()[CHANNEL] ?? []);
check('el historial restaurado entra al prompt', history.messages(CHANNEL).length === 2);

dropHistory(CHANNEL);
rmSync(config.statePath, { force: true });
check('olvidar borra el historial', !(CHANNEL in historySnapshot()));

console.log('hint por turno');
const caine = CHARACTERS.caine;
const normal = PRESETS.normal;
const plain = turnHint(caine, 'Caine, hoy tuve un día largo.', normal.hint, 'Aaron', ['le gusta el pistacho']);
check('el hint lleva el empujón del preset', plain.includes(normal.hint));
check('el hint lleva el nombre del que habla', plain.includes('Aaron'));
check('el hint lleva las notas', plain.includes('pistacho'));
check('sin preguntar por el mundo no hay lore', !plain.toLowerCase().includes('bubble'));

const lore = turnHint(caine, 'Caine, ¿por qué no pueden salir del circo?', normal.hint, 'Aaron');
check('preguntando por el mundo entra el lore', lore.toLowerCase().includes('bubble'));

const askedLuna = turnHint(caine, 'Caine, ¿por qué mencionas tanto la Luna?', normal.hint);
check('la Luna cuenta como pregunta del mundo', askedLuna.toLowerCase().includes('vacío'));

console.log('presets y personajes');
for (const name of Object.keys(PRESETS)) {
  check(`preset ${name} es válido`, isPreset(name));
  check(`preset ${name} tiene frases`, PRESETS[name as keyof typeof PRESETS].sentences > 0);
}
applyPreset('rapido');
check('applyPreset cambia el step del TTS', config.numStep === PRESETS.rapido.numStep);
applyPreset('normal');

for (const id of Object.keys(CHARACTERS)) {
  const character = characterFor(id);
  check(`personaje ${id} se resuelve`, character.id === id);
  check(`personaje ${id} tiene disparadores`, character.triggers.length > 0);
  check(`personaje ${id} tiene voz`, Boolean(character.voice));
  check(`personaje ${id} usa un preset real`, isPreset(character.preset));
}
check('un personaje inexistente cae en el default', characterFor('no-existe').id === characterFor(null).id);
check('isCharacter acepta caine', isCharacter('caine'));
check('isCharacter rechaza basura', !isCharacter('pikachu'));

console.log('audio');
{
  // Regression: `normalize` reads the loudness target from config. The module
  // once forgot that import, so every line threw "config is not defined" while
  // synthesising — the turn looked fine in the log and nothing ever played.
  const { normalize } = await import('../src/audio');
  const peakOf = (buf: Buffer): number => {
    let peak = 0;
    for (let i = 0; i < buf.length >> 1; i += 1) {
      peak = Math.max(peak, Math.abs(buf.readInt16LE(i * 2)) / 32768);
    }
    return peak;
  };
  const line = Buffer.alloc(24000 * 2);
  for (let i = 0; i < 24000; i += 1) line.writeInt16LE(Math.round(Math.sin(i / 12) * 300), i * 2);
  const lifted = normalize(line);
  check('normalize sube una línea floja', peakOf(lifted) > peakOf(line) * 2, `${peakOf(line).toFixed(3)} -> ${peakOf(lifted).toFixed(3)}`);

  // One spike and silence: RMS is tiny but the peak is already at the top, so
  // only the limiter can keep the line under the ceiling.
  const spike = Buffer.alloc(24000 * 2);
  spike.writeInt16LE(30000, 4000);
  check('normalize respeta el techo', peakOf(normalize(spike)) <= 10 ** (config.peakCeilingDb / 20) + 0.002, peakOf(normalize(spike)).toFixed(3));

  const silence = Buffer.alloc(4000);
  check('normalize deja el silencio quieto', normalize(silence).equals(silence));
}

console.log('barge-in');
{
  // Regression: the gate must count real speech and ignore room noise, or every
  // breath and every hiss cuts Caine mid-sentence.
  const { speechMsAbove } = await import('../src/listen');
  const bytesPerSecond = 48000 * 2 * 2;
  const stereoTone = (amplitude: number, step: number): Buffer => {
    const buf = Buffer.alloc(bytesPerSecond);
    for (let i = 0; i < 48000; i += 1) {
      const value = Math.round(Math.sin(i / step) * amplitude);
      buf.writeInt16LE(value, i * 4);
      buf.writeInt16LE(value, i * 4 + 2);
    }
    return buf;
  };
  const voice = speechMsAbove(stereoTone(9000, 8), config.bargeInRmsDb);
  check('una voz normal sí interrumpe', voice >= 900, `${voice} ms`);
  const hiss = speechMsAbove(stereoTone(40, 3), config.bargeInRmsDb);
  check('un siseo de fondo no interrumpe', hiss === 0, `${hiss} ms`);
  check('el gate pide al menos medio segundo', config.bargeInMs >= 500 && config.bargeInMs <= 2000, `${config.bargeInMs} ms`);
}

console.log('precalentado');
{
  // The warm-up sends a generated WAV to Whisper at boot. A malformed header
  // makes the backend answer 400 and the first sentence pays the 7 s load.
  const { silentWav } = await import('../src/listen');
  const wav = silentWav(1);
  check(
    'el clip de silencio es un WAV',
    wav.subarray(0, 4).toString('ascii') === 'RIFF' && wav.subarray(8, 12).toString('ascii') === 'WAVE',
  );
  check('un segundo a 16 kHz', wav.length === 44 + 16_000 * 2, `${wav.length} bytes`);
  check('silencio puro', wav.subarray(44).every((byte) => byte === 0));
}

console.log('eco del prompt de Whisper');
{
  // Live call, 2026-11-17: with no speech in the clip Whisper returned
  // "Bienvenidos a Charla con caine.", the exact test missed it and the bot
  // answered its own prompt. Containment catches it; a person saying the
  // trigger word (or words that merely share tokens) must still get through.
  const { isPromptEcho } = await import('../src/listen');
  const prompt = 'Charla con CAINE.';
  check('el prompt literal es un eco', isPromptEcho('Charla con caine.', prompt));
  check('un eco con arranque extra se detecta', isPromptEcho('Bienvenidos a Charla con caine.', prompt));
  check('un eco recortado se detecta', isPromptEcho('charla con caine', prompt));
  check('solo el nombre no es un eco', !isPromptEcho('Caine', prompt));
  check('una frase real no es un eco', !isPromptEcho('Caine, ¿me cuentas un chiste?', prompt));
  check('palabras sueltas no son un eco', !isPromptEcho('Charla conmigo sobre el trabajo', prompt));
  check('sin prompt no hay eco', !isPromptEcho('Charla con caine.', ''));
}

console.log('fallos del backend de voz');
{
  // backend.log showed one 429 while several lines queued behind the single GPU
  // worker. Before, that line was dropped and the answer had a hole in it.
  const { isRetriableTtsStatus } = await import('../src/voicestudio');
  check('un 429 del backend se reintenta', isRetriableTtsStatus(429));
  check('un 503 (cargando) se reintenta', isRetriableTtsStatus(503));
  check('un 502/504 se reintenta', isRetriableTtsStatus(502) && isRetriableTtsStatus(504));
  check('una conexión caída se reintenta', isRetriableTtsStatus(0));
  check('un 400 no se reintenta', !isRetriableTtsStatus(400));
  check('un 403 de licencia no se reintenta', !isRetriableTtsStatus(403));
  check('un 500 interno no se reintenta a ciegas', !isRetriableTtsStatus(500));
}

console.log('captura muda');
{
  // Live call 2026-11-18: five clips at peak -51..-61 dB were transcribed one
  // after another, 30-65 s each, all "sin texto reconocible". The one that
  // carried a voice peaked at -17 dB. Cheaper to say "subí el micrófono".
  const { isTooQuiet, levelPcm } = await import('../src/listen');
  check('un clip a -51 dB no va al ASR', isTooQuiet(-51));
  check('un clip a -61 dB tampoco', isTooQuiet(-61));
  check('una voz a -17 dB sí se transcribe', !isTooQuiet(-17));
  check('el umbral deja pasar justo el límite', !isTooQuiet(config.minCaptureDb));
  check('silencio absoluto se descarta', isTooQuiet(-Infinity));

  // The decision is only useful if the measurement feeds it: a real voice peaks
  // around -11 dB here, the hiss that cost 65 s of ASR peaks at -64.
  const tone = (amplitude: number): Buffer => {
    const buf = Buffer.alloc(24_000 * 2);
    for (let i = 0; i < 24_000; i += 1) buf.writeInt16LE(Math.round(Math.sin(i / 10) * amplitude), i * 2);
    return buf;
  };
  const voiceLevel = levelPcm(tone(9000));
  const hissLevel = levelPcm(tone(20));
  check('la medición de una voz da pico alto', !isTooQuiet(voiceLevel.peakDb), `${voiceLevel.peak} dB`);
  check('la medición de un siseo da pico bajo', isTooQuiet(hissLevel.peakDb), `${hissLevel.peak} dB`);
}

console.log('frase que llega mientras responde');
{
  // A double answer or a lost phrase would only show up mid-call, with a person
  // waiting; these are the rules, checked here instead of live.
  const { PendingPhrases, decideWhileBusy } = await import('../src/gate');
  check('sin sonido se reemplaza', decideWhileBusy(false) === 'replace');
  check('con sonido se guarda', decideWhileBusy(true) === 'queue');

  const queue = new PendingPhrases<string>();
  queue.offer('g1', 'primera');
  queue.offer('g1', 'segunda');
  check('gana la frase más nueva', queue.take('g1') === 'segunda');
  check('una frase se contesta una sola vez', queue.take('g1') === undefined);
  check('sin nada pendiente no hay frase', queue.take('g2') === undefined);

  queue.offer('g3', 'algo');
  check('has ve lo pendiente', queue.has('g3'));
  queue.clear('g3');
  check('clear lo borra', !queue.has('g3'));

  // Two guilds are independent: the bot shares one GPU but not one queue.
  queue.offer('a', 'de A');
  queue.offer('b', 'de B');
  check('cada servidor tiene su frase', queue.take('a') === 'de A' && queue.take('b') === 'de B');
}

console.log('modelo y voz en la misma GPU de 6 GB');
{
  // Measured 2026-11-18 on the RTX 3050: a model that does not fit and is left
  // partly offloaded (12B, num_gpu=8) held only 0.6 GB of VRAM and still pushed
  // every TTS line from 2,8 s to 49,5 s. The 4B fits (1.7 GB) and coexists with
  // the TTS at 2,8 s. The presets encode that, so a future edit cannot lose it
  // without failing here.
  check('normal no pone el 12B en la GPU', PRESETS.normal.numGpu === 0);
  check('calidad tampoco', PRESETS.calidad.numGpu === 0);
  check('rápido sí usa la GPU (el 4B entra)', (PRESETS.rapido.numGpu ?? 0) > 0);

  applyPreset('normal');
  check('aplicar normal deja el modelo en CPU', config.ollamaNumGpu === 0, `num_gpu=${config.ollamaNumGpu}`);
  applyPreset('rapido');
  check('aplicar rápido lo devuelve a la GPU', config.ollamaNumGpu === 16, `num_gpu=${config.ollamaNumGpu}`);
}

console.log('caché de prompt de Ollama');
{
  // Measured 2026-11-18 on the 12B in CPU: with the hint appended to the system
  // prompt, every turn re-read the 370-token sheet (16-19 s to the first token).
  // With the hint at the end of the user message: 2,8 s. Ollama only reuses a
  // prefix that is byte-identical, so the system message must never change.
  const { History } = await import('../src/ollama');
  const history = new History(12, 'HOJA DE PERSONAJE');
  history.add('c1', { role: 'user', content: 'hola' });
  const first = history.messages('c1', 'sé breve');
  history.add('c1', { role: 'assistant', content: 'buenas' });
  history.add('c1', { role: 'user', content: 'otra cosa' });
  const second = history.messages('c1', 'sé breve, hablás con Ana');

  check('el system no cambia con el hint', first[0].content === second[0].content);
  check('el system es la hoja pelada', second[0].content === 'HOJA DE PERSONAJE');
  // Everything the model already saw stays byte-identical; only the message being
  // answered carries the hint. That is what keeps the prefix cache hit.
  const stored = history.snapshot('c1');
  const prefix = [
    { role: 'system', content: 'HOJA DE PERSONAJE' },
    ...stored.slice(0, -1),
  ];
  check(
    'solo el último mensaje cambia',
    JSON.stringify(second.slice(0, -1)) === JSON.stringify(prefix),
  );
  check(
    'el hint viaja en el último mensaje',
    String(second[second.length - 1].content).includes('hablás con Ana'),
  );
  check(
    'el historial guardado queda sin hint',
    stored[stored.length - 1]?.content === 'otra cosa',
  );
  check('sin hint el último mensaje queda intacto', history.messages('c1').at(-1)?.content === 'otra cosa');
}

console.log('presupuesto y banderas');
applyPreset('normal');
check('una charla no pide historia', replyBudget('Caine, ¿cómo estás?') === config.ollamaShortSentences);
check('un chiste es corto', replyBudget('Caine, cuéntame un chiste') === config.ollamaShortSentences);
check('una historia desbloquea el tope largo', replyBudget('Caine, cuéntame una historia') === config.ollamaMaxSentences);
check('una explicación también', replyBudget('Caine, explícame el circo') === config.ollamaMaxSentences);

const clean = checkFlags('Amargo y compartido: mejora en manos ajenas.', '¿Qué opinas del mate?');
check('una respuesta limpia no marca nada', !clean.voseo.length && !clean.lore.length && !clean.markdown && !clean.empty);
const dirty = checkFlags('Che, **tenés** razón.', '¿Qué opinas?');
check('el voseo se detecta', dirty.voseo.length > 0, dirty.voseo.join(','));
check('el markdown se detecta', dirty.markdown);
// "vacío" is not a flag on purpose: it is an ordinary Spanish word ("sensación
// de vacío") and flagged real empathy as a lore leak.
const loreLeak = checkFlags('La Luna no perdona, y el espectáculo sigue.', '¿Te gusta el fútbol?');
check('el lore fuera de tema se detecta', loreLeak.lore.length >= 2, loreLeak.lore.join(','));
const empathy = checkFlags('Entiendo esa sensación de vacío que tienes.', 'Estoy bajón.');
check('la empatía no se confunde con lore', empathy.lore.length === 0, empathy.lore.join(','));
check('una respuesta vacía se detecta', checkFlags('   ', 'hola').empty);

console.log(failures ? `\n${failures} chequeo(s) fallaron` : '\ntodo en orden');
process.exit(failures ? 1 : 0);
