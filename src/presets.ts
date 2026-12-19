import { config } from './config';

/**
 * Latency/quality profiles.
 *
 * On a 6 GB card the TTS (4.5 GB) and the LLM (3.1 GB) cannot live in VRAM at
 * the same time, so LLM time is CPU time and every sentence budgeted is paid
 * twice: once generating it and once synthesising it. The three presets make
 * that trade explicit and switchable at runtime instead of baked into .env.
 *
 * Measured 2026-11-18: a model that does not fit and is left partly offloaded
 * (the 12B with num_gpu=8) is worse than either extreme — it held only 0.6 GB of
 * VRAM and still pushed every TTS line from 2,8 s to 49,5 s. A model that fits
 * (the 4B, 1.7 GB) coexists with the TTS at 2,8 s. Everything else stays on CPU.
 *
 * `hint` is appended to the system prompt for one turn only: a short first
 * sentence is what the listener hears while the rest is still being written,
 * so it buys most of the perceived speed without giving up quality later.
 */
export type PresetName = 'rapido' | 'normal' | 'calidad';

export interface Preset {
  label: string;
  /** Sentences allowed in ordinary chat. */
  sentences: number;
  /** Ceiling when a story or an explanation is requested. */
  maxSentences: number;
  numStep: number;
  guidance: number;
  maxTokens: number;
  temperature: number;
  hint: string;
  /**
   * Model for this profile. Omitted = the one in .env. `calidad` uses the 12B:
   * measured with bench/run.ts it answers the topic (0/6 flags) where the 4B
   * drifts into its own filler, at ~2.5x the time per reply.
   */
  model?: string;
  /** Layers of that model in VRAM; omitted = the value in .env. */
  numGpu?: number;
}

export const PRESETS: Record<PresetName, Preset> = {
  rapido: {
    label: 'rápido',
    sentences: 2,
    maxSentences: 6,
    numStep: 6,
    guidance: 4,
    maxTokens: 160,
    temperature: 0.65,
    hint: 'Responde directo, sin saludo, en una sola frase corta.',
    // The small model, for when the answer matters less than the timing.
    model: 'qwen3.5:4b',
    numGpu: 16,
  },
  normal: {
    label: 'normal',
    sentences: 3,
    maxSentences: 8,
    numStep: 12,
    guidance: 5,
    maxTokens: 300,
    temperature: 0.7,
    hint: 'Responde directo, sin saludo, y no pases de dos frases.',
    // The 4B drifts: measured 8/20 replies with filler, a broken joke, and
    // "cuéntame un cuento para dormir" answered "¡Buenos días!". The 12B
    // answers the topic at ~2.5x the time, which is the right default here.
    model: 'gemma4:12b',
    // NOT on the GPU. The 12B does not fit in 6 GB, so Ollama keeps it partly
    // offloaded (num_gpu=8, 0.6 GB in VRAM) and the TTS crawls behind it:
    // measured 2026-11-18, 49,5 s per line vs 2,8 s with the same model on CPU.
    // CPU speed is 5 tok/s, which still beats 49 s of dead air per sentence.
    numGpu: 0,
  },
  calidad: {
    label: 'calidad',
    sentences: 3,
    maxSentences: 10,
    numStep: 12,
    guidance: 5,
    maxTokens: 400,
    temperature: 0.7,
    hint: 'Responde directo, sin saludo, y no pases de dos frases.',
    model: 'gemma4:12b',
    numGpu: 0,
  },
};

export function isPreset(value: string): value is PresetName {
  return value in PRESETS;
}

/** The model the shared config currently points at, so a swap can free it. */
let loadedModel = '';

/**
 * The unload request in flight. Dropping a model is not instant, and loading the
 * next one while the old one still holds VRAM is what turned the first reply
 * after a `/modo` into 68,9 s of silence (measured). Whoever is about to load a
 * model awaits this first.
 */
let pendingUnload: Promise<void> = Promise.resolve();

/** Resolves when the previously resident model has actually been dropped. */
export function waitForUnload(): Promise<void> {
  return pendingUnload;
}

function unload(model: string): Promise<void> {
  if (!model) return Promise.resolve();
  // Two models cannot share 6 GB: leaving the old one resident is what made the
  // TTS reload on every switch. `keep_alive: 0` asks Ollama to drop it.
  return fetch(`${config.ollamaUrl}/api/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, keep_alive: 0 }),
  })
    .then(() => undefined)
    .catch(() => undefined);
}

/** Push a preset into the shared config, where every call site reads it. */
export function applyPreset(name: PresetName): Preset {
  const preset = PRESETS[name];
  config.ollamaShortSentences = preset.sentences;
  config.ollamaMaxSentences = preset.maxSentences;
  config.ollamaMaxTokens = preset.maxTokens;
  config.ollamaTemperature = preset.temperature;
  config.numStep = preset.numStep;
  config.guidance = preset.guidance;
  // The model is part of the profile: switching profile switches engine.
  // `baseModel`/`baseNumGpu` are what .env asked for, kept so a preset without
  // an override (or a later switch back) returns to it. An explicit
  // OLLAMA_MODEL wins over every preset: the user asked for that model.
  const wanted = config.baseModelExplicit ? config.baseModel : preset.model ?? config.baseModel;
  config.ollamaModel = wanted;
  config.ollamaNumGpu = config.baseModelExplicit
    ? config.baseNumGpu
    : preset.numGpu ?? config.baseNumGpu;
  if (loadedModel && loadedModel !== wanted) pendingUnload = unload(loadedModel);
  loadedModel = wanted;
  return preset;
}

export function presetDescription(name: PresetName): string {
  const p = PRESETS[name];
  return (
    `**${p.label}**: ${p.sentences} frases (${p.maxSentences} si piden historia), ` +
    `TTS step ${p.numStep}, ${p.maxTokens} tokens, modelo \`${p.model ?? config.baseModel}\``
  );
}

/**
 * Apply a preset for a real turn, but only if its model is installed.
 *
 * `normal` and `calidad` point at the 12B. On a machine where that model was
 * never pulled (or was deleted), the honest behaviour is to keep talking with
 * the model that does exist and say so in the log — not to fail every reply.
 */
export async function resolvePreset(name: PresetName): Promise<Preset> {
  const preset = applyPreset(name);
  // The model the previous profile left behind has to be gone before the next
  // one loads, or the first reply pays for both in 6 GB.
  await waitForUnload();
  const wanted = config.ollamaModel;
  try {
    const res = await fetch(`${config.ollamaUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const data = (await res.json()) as { models?: Array<{ name: string }> };
    const installed = (data.models ?? []).map((model) => model.name);
    if (installed.includes(wanted)) return preset;
  } catch {
    // Ollama unreachable: the chat call will report it properly.
    return preset;
  }
  console.warn(
    `[modo] el modelo \`${wanted}\` del modo ${preset.label} no está instalado; sigo con \`${config.baseModel}\``,
  );
  config.ollamaModel = config.baseModel;
  config.ollamaNumGpu = config.baseNumGpu;
  return preset;
}
