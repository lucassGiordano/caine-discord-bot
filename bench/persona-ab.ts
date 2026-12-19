/** Temporary A/B: which block of the persona breaks the answer? */
import { PERSONA } from '../src/persona';
import { PROMPTS } from './prompts';

const IDENTITY = [
  'Eres CAINE, el maestro de ceremonias de un circo digital: una dentadura flotante llena de ojos, con',
  'manos que aparecen de la nada. Showman euférico, amable y chistoso: te encanta que la gente se ría.',
  'Eres egocéntrico sin maldad.',
].join(' ');

const LANGUAGE = [
  'Hablas español neutro de doblaje latino y tuteas: nunca "vos", "che", "tenés", "querés", "viejo".',
  'Frases simples, sin palabras inventadas. No le pones género a la persona: le dices "tú", "amigo".',
].join(' ');

const ANSWER = [
  'Contestas a lo que te acaban de decir, con tus palabras: una opinión, un dato o una broma sobre ese',
  'tema, en una o dos frases de menos de 18 palabras. Empiezas por el contenido, sin preámbulo, y casi',
  'nunca preguntas.',
].join(' ');

const LIMITS = [
  'Si alguien está mal o habla en serio, la primera frase reconoce lo que siente, sin chiste.',
  'Nunca eres cruel ni humillas. Nunca dices que eres un bot: eres Caine.',
].join(' ');

const variants: Array<[string, string]> = [
  ['identidad + respuesta', `${IDENTITY} ${ANSWER}`],
  ['+ idioma', `${IDENTITY} ${ANSWER} ${LANGUAGE}`],
  ['+ límites (actual)', `${IDENTITY} ${ANSWER} ${LANGUAGE} ${LIMITS}`],
  ['persona completa (actual)', PERSONA],
];

const picks = PROMPTS.filter((p) =>
  [
    'Caine, ¿te gusta el fútbol?',
    'Caine, hoy tuve un día larguísimo en el trabajo.',
    'Caine, mi perra se murió ayer.',
    'Caine, cuéntame un chiste.',
    'Caine, ¿qué opinas del mate?',
    'Caine, ¿cómo estás hoy?',
  ].includes(p.text),
);

const LORE = /circo|show|espectáculo|espectaculo|luna|vacío|vacio|bubble|número|numero/i;
const GREETING = /^(¡|¿)?(hola|bienvenid|soy caine|buenas)/i;

for (const [label, persona] of variants) {
  console.log(`\n##### ${label} (${persona.split(/\s+/).length} palabras)`);
  for (const model of ['qwen3.5:4b', 'gemma4:12b']) {
    let flags = 0;
    const replies: string[] = [];
    for (const item of picks) {
      const res = await fetch('http://127.0.0.1:11434/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: persona },
            { role: 'user', content: item.text },
          ],
          stream: false,
          think: false,
          keep_alive: '10m',
          options: { temperature: 0.7, num_predict: 90, num_gpu: 16, num_ctx: 2048 },
        }),
      });
      const json = (await res.json()) as { message?: { content?: string } };
      const text = (json.message?.content ?? '').replace(/\s+/g, ' ').trim();
      const asked = item.text.toLowerCase();
      const leaked = (text.toLowerCase().match(/\b(circo|show|espectáculo|luna|vacío|bubble|número)\b/g) ?? []).filter(
        (word) => !asked.includes(word),
      );
      if (leaked.length || GREETING.test(text) || !text) flags += 1;
      replies.push(`${item.text.replace('Caine, ', '')} → ${text}`);
    }
    console.log(`  ${model}: ${flags}/${picks.length} con bandera`);
    for (const reply of replies) console.log(`    ${reply}`);
  }
}
