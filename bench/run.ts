/**
 * The benchmark. Runs the real reply path (src/ollama.ts, same prompt, same
 * budget) over the corpus and prints what decides a configuration:
 *
 *   ttfs   seconds until the first speakable sentence — what the listener feels
 *   total  seconds until the whole answer exists
 *   flags  voseo, lore leakage, markdown, empty answer
 *
 * With --tts it also synthesises the first sentence, which is the only honest
 * end-to-end number: talking over the reply is what "slow" means to the user.
 *
 * Usage:
 *   bun bench/run.ts
 *   bun bench/run.ts --preset=rapido --model=qwen3.5:4b --repeat=1
 *   bun bench/run.ts --tts --out=bench/results/baseline.json
 */
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from '../src/config';
import { History, chatStream, replyBudget } from '../src/ollama';
import { applyPreset, isPreset, presetDescription, PRESETS, waitForUnload, type PresetName } from '../src/presets';
import { CHARACTERS, turnHint } from '../src/characters';
import { PROMPTS, checkFlags } from './prompts';

function arg(name: string): string | undefined {
  const hit = process.argv.slice(2).find((value) => value.startsWith(`--${name}=`));
  return hit?.slice(name.length + 3);
}

const flag = (name: string): boolean => process.argv.slice(2).includes(`--${name}`);

const presetArg = arg('preset') ?? config.preset;
if (!isPreset(presetArg)) {
  console.error(`preset desconocido: ${presetArg} (usa ${Object.keys(PRESETS).join(', ')})`);
  process.exit(1);
}
const presetName = presetArg as PresetName;
const preset = applyPreset(presetName);

if (arg('model')) config.ollamaModel = arg('model') as string;
if (arg('num-gpu')) config.ollamaNumGpu = Number(arg('num-gpu'));
if (arg('num-ctx')) config.ollamaNumCtx = Number(arg('num-ctx'));
if (arg('temp')) config.ollamaTemperature = Number(arg('temp'));
if (arg('penalty')) config.ollamaRepeatPenalty = Number(arg('penalty'));
if (arg('top-p')) config.ollamaTopP = Number(arg('top-p'));
const repeat = Number(arg('repeat') ?? '1');
const withTts = flag('tts');
const noHint = flag('no-hint');
const limit = Number(arg('limit') ?? String(PROMPTS.length));
const outPath = arg('out');
// A/B the character sheet without editing src/persona.ts: --persona=ruta.txt
const personaFile = arg('persona');
if (personaFile) config.systemPrompt = readFileSync(personaFile, 'utf8').trim();

// Imported after the overrides so the TTS call picks up the preset's step count.
const { synthesize } = await import('../src/voicestudio');

// A model swap is measured from a clean card: without waiting for the previous
// model to leave VRAM, the first prompt pays both loads and the ttfs p90 is a
// number about the harness, not the profile.
await waitForUnload();

interface Row {
  prompt: string;
  kind: string;
  ttfs: number;
  total: number;
  words: number;
  sentences: number;
  tts: number;
  reply: string;
  voseo: string[];
  lore: string[];
  markdown: boolean;
  empty: boolean;
  relleno: string[];
}

const rows: Row[] = [];

for (let round = 0; round < repeat; round += 1) {
  for (const item of PROMPTS.slice(0, limit)) {
    const history = new History(8);
    const started = Date.now();
    let firstSentenceAt = 0;
    const spoken: string[] = [];
    let firstSentence = '';

    // The prompt under test has to be IN the conversation. Without this the
    // model only saw the system prompt and invented an answer, which is what
    // made every earlier run look like the model ignored the topic.
    history.add('bench', { role: 'user', content: item.text });

    const answer = await chatStream(
      history.messages('bench', noHint ? undefined : turnHint(CHARACTERS.caine, item.text, preset.hint)),
      {
        onSentence: (sentence) => {
          if (!firstSentenceAt) {
            firstSentenceAt = Date.now();
            firstSentence = sentence;
          }
          spoken.push(sentence);
        },
      },
      replyBudget(item.text),
    ).catch((error: Error) => {
      console.error(`  ✗ ${item.text}: ${error.message}`);
      return '';
    });

    const total = (Date.now() - started) / 1000;
    let ttsSeconds = 0;
    if (withTts && firstSentence) {
      const ttsStart = Date.now();
      await synthesize(firstSentence).catch(() => undefined);
      ttsSeconds = (Date.now() - ttsStart) / 1000;
    }

    const text = spoken.join(' ') || answer;
    const flags = checkFlags(text, item.text);
    rows.push({
      prompt: item.text,
      kind: item.kind,
      ttfs: firstSentenceAt ? (firstSentenceAt - started) / 1000 : total,
      total,
      words: text.split(/\s+/).filter(Boolean).length,
      sentences: spoken.length,
      tts: ttsSeconds,
      reply: text,
      ...flags,
    });

    const seconds = `ttfs ${rows[rows.length - 1].ttfs.toFixed(1)}s`;
    const marks = [
      flags.voseo.length ? `VOSEO(${flags.voseo.join(' ')})` : '',
      flags.lore.length ? `LORE(${flags.lore.join(' ')})` : '',
      flags.relleno.length ? `RELLENO(${flags.relleno.join(' ')})` : '',
      flags.markdown ? 'MARKDOWN' : '',
      flags.empty ? 'VACÍA' : '',
    ].filter(Boolean);
    console.log(`  ${seconds.padEnd(12)} ${marks.join(' ').padEnd(24)} ${item.text}`);
  }
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / (values.length || 1);
const pct = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
};

const ttfs = rows.map((row) => row.ttfs);
const totals = rows.map((row) => row.total);
const ttsTimes = rows.map((row) => row.tts).filter((value) => value > 0);
const flagCount = rows.filter((row) => row.voseo.length || row.lore.length || row.markdown || row.empty).length;

console.log(`\n--- ${presetName} · ${config.ollamaModel} · num_gpu=${config.ollamaNumGpu} · ctx=${config.ollamaNumCtx} ---`);
console.log(
  `ttfs   media ${mean(ttfs).toFixed(1)} s · p50 ${pct(ttfs, 0.5).toFixed(1)} s · p90 ${pct(ttfs, 0.9).toFixed(1)} s · máx ${Math.max(...ttfs).toFixed(1)} s`,
);
console.log(`total  media ${mean(totals).toFixed(1)} s · p90 ${pct(totals, 0.9).toFixed(1)} s`);
if (ttsTimes.length) {
  console.log(`tts    media ${mean(ttsTimes).toFixed(1)} s por primera frase (step ${config.numStep})`);
  console.log(
    `oido   media ${(mean(ttfs) + mean(ttsTimes)).toFixed(1)} s hasta el primer sonido`,
  );
}
console.log(`frases media ${mean(rows.map((row) => row.sentences)).toFixed(1)} · palabras media ${mean(rows.map((row) => row.words)).toFixed(1)}`);
console.log(`banderas ${flagCount}/${rows.length} respuestas`);

// The character metric that matters: a casual chat must never turn into a plug
// for the circus. `historia` prompts ask about the world on purpose, so they are
// counted apart — mixing them hid the leak (9/20 birds flagged, but the honest
// number is how many *charlas* leaked).
const casual = rows.filter((row) => row.kind === 'charla');
const casualLeaks = casual.filter((row) => row.lore.length > 0 || row.empty);
console.log(`charla  ${casualLeaks.length}/${casual.length} con fugas de mundo o vacías`);
const casualFiller = casual.filter((row) => row.relleno.length > 0);
console.log(`relleno ${casualFiller.length}/${casual.length} con tono de asistente`);
for (const row of rows.filter((r) => r.voseo.length || r.lore.length || r.markdown || r.empty)) {
  console.log(`  ⚠ ${row.prompt} → ${[...row.voseo, ...row.lore].join(', ') || (row.markdown ? 'markdown' : 'vacía')}`);
}

if (flag('verbose')) {
  for (const row of rows) console.log(`\n> ${row.prompt}\n  ${row.reply}`);
}

if (outPath) {
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(
    outPath,
    JSON.stringify({ preset: presetName, model: config.ollamaModel, numGpu: config.ollamaNumGpu, ctx: config.ollamaNumCtx, rows }, null, 2),
    'utf8',
  );
  console.log(`\nguardado en ${outPath}`);
}
