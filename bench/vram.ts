/**
 * How much VRAM does the TTS actually hold, and how much does that leave for a
 * partial LLM offload? Answer with numbers instead of hope.
 *
 * It synthesises one line (which loads the weights), reads nvidia-smi, then
 * asks Ollama to keep the model resident and reads again — the second number is
 * what a reply actually sees when both engines are in play.
 */
import { execSync } from 'node:child_process';
import { config } from '../src/config';
import { synthesize } from '../src/voicestudio';

function vram(label: string): void {
  try {
    const out = execSync('nvidia-smi --query-gpu=memory.used,memory.free --format=csv,noheader', {
      encoding: 'utf8',
    }).trim();
    console.log(`${label.padEnd(28)} usado/libre: ${out}`);
  } catch (error) {
    console.log(`${label}: no pude leer nvidia-smi (${(error as Error).message})`);
  }
}

vram('sin nada cargado');

const startedAt = Date.now();
await synthesize('Hola, soy Caine.');
console.log(`TTS cargado en ${((Date.now() - startedAt) / 1000).toFixed(1)} s`);
vram('con TTS caliente');

// Keep the LLM resident so its footprint counts too.
await fetch(`${config.ollamaUrl}/api/generate`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: config.ollamaModel,
    prompt: 'hola',
    stream: false,
    keep_alive: '10m',
    options: { num_predict: 1, num_gpu: config.ollamaNumGpu, num_ctx: config.ollamaNumCtx },
  }),
}).catch(() => undefined);
vram('con TTS y LLM');
