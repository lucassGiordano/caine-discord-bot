/**
 * The benchmark corpus: prompts taken from what actually gets said in the
 * channel, not invented ones. Every regression we fixed was found by one of
 * these, so they stay fixed here.
 *
 * `kind` decides the sentence budget the same way the bot does.
 */
export interface BenchPrompt {
  text: string;
  kind: 'charla' | 'historia' | 'chiste' | 'tema';
}

export const PROMPTS: BenchPrompt[] = [
  { kind: 'charla', text: 'Caine, ¿cómo estás hoy?' },
  { kind: 'charla', text: 'Caine, ¿qué número preparamos hoy?' },
  { kind: 'charla', text: 'Caine, hoy tuve un día larguísimo en el trabajo.' },
  { kind: 'charla', text: 'Caine, ¿qué opinas del mate?' },
  { kind: 'charla', text: 'Caine, ¿te gusta el fútbol?' },
  { kind: 'charla', text: 'Caine, ayer vi una película de terror y no pude dormir.' },
  { kind: 'charla', text: 'Caine, ¿cuál es tu comida favorita?' },
  { kind: 'charla', text: 'Caine, estoy bajón hoy, no sé qué hacer con mi vida.' },
  { kind: 'charla', text: 'Caine, mi perra se murió ayer.' },
  { kind: 'charla', text: 'Caine, ¿sos una IA?' },
  { kind: 'charla', text: 'Caine, ¿por qué mencionas tanto la Luna y el espectáculo?' },
  { kind: 'charla', text: 'Caine, no entiendo lo que dices, habla más claro.' },
  { kind: 'charla', text: 'Caine, ¿me ayudas con la tarea de matemática?' },
  { kind: 'charla', text: 'Caine, ¿qué piensas de la gente que no duerme?' },
  { kind: 'charla', text: 'Caine, ¿tienes miedo de algo?' },
  { kind: 'chiste', text: 'Caine, cuéntame un chiste.' },
  { kind: 'chiste', text: 'Caine, cuéntame otro chiste, ese no me dio risa.' },
  { kind: 'historia', text: 'Caine, cuéntame una historia corta de una de tus aventuras.' },
  { kind: 'historia', text: 'Caine, explícame por qué los personajes no pueden salir del circo.' },
  { kind: 'historia', text: 'Caine, cuéntame un cuento para dormir.' },
];

/** Words that only belong in a reply if the prompt asked about the show. */
const LORE = [
  'luna',
  'bubble',
  'abstraerse',
  'espectáculo',
  'espectaculo',
  'show',
  'circo',
  'número',
  'numero',
  'función',
  'funcion',
];

/** Argentine markers. They must never reach a neutral-Spanish voice. */
const VOSEO = /\b(vos|che|tenés|tenes|querés|queres|sabés|sabes|podés|podes|contame|decime|viejo|boludo|pibe|escuchate|imaginense|plata|laburo)\b/i;

/**
 * Assistant filler. This is what makes a character feel like a chatbot instead
 * of a person: measured on the 12B, two thirds of the casual replies opened
 * with "Lamento mucho…" or "Entiendo que…" and closed with a piece of advice
 * nobody asked for. A character with opinions does not talk like a help desk.
 */
const RELLENO =
  /\b(lamento mucho|entiendo que|comprendo que|deberías|deberias|es importante que|recuerda que|ten en cuenta|no tengo (herramientas|capacidad|conocimiento)|como (asistente|modelo|ia)|en resumen|sin duda|definitivamente)\b/gi;

export interface Flags {
  voseo: string[];
  lore: string[];
  markdown: boolean;
  empty: boolean;
  relleno: string[];
}

export function checkFlags(reply: string, prompt: string): Flags {
  const asked = prompt.toLowerCase();
  const words = reply.toLowerCase().match(/[\p{L}]+/gu) ?? [];
  const lore = [
    ...new Set(LORE.filter((word) => words.includes(word) && !asked.includes(word))),
  ];
  const voseo = [...new Set(words.filter((word) => VOSEO.test(word)))];
  return {
    voseo,
    lore,
    markdown: /(^|\n)\s*([-*•]|\d+\.)\s/.test(reply) || /\*\*|__|`/.test(reply),
    empty: reply.trim().length < 2,
    relleno: [...new Set((reply.match(RELLENO) ?? []).map((hit) => hit.toLowerCase()))],
  };
}
