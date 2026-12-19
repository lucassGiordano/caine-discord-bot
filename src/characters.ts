import { config } from './config';
import { PERSONA } from './persona';
import type { PresetName } from './presets';

/**
 * A character is everything that changes when you swap the personality: the
 * sheet the model reads, the cloned voice, the words that wake it, and the
 * preset it defaults to. Adding one is a new entry here — no other file needs
 * to know about it.
 *
 * Voice profiles are VoiceStudio profiles (name or id); `/voz` still overrides
 * the voice for a guild without touching the character.
 */
export interface Character {
  id: string;
  /** How it introduces itself in /estado and /personaje. */
  name: string;
  /** Character sheet, in the register it should speak. */
  persona: string;
  /** Default VoiceStudio profile for this character. */
  voice: string;
  /** Words that count as naming it, fuzzy-matched by edit distance. */
  triggers: string[];
  preset: PresetName;
  /** Optional line spoken when it joins a channel. */
  greeting?: string;
  /**
   * What the character knows about its own world. It is NOT in the persona:
   * a 4B model recites any proper noun it reads, so lore leaves the prompt
   * unless the person actually asks about it (src/index.ts decides that).
   */
  lore?: string;
}

export const CHARACTERS: Record<string, Character> = {
  caine: {
    id: 'caine',
    name: 'Caine',
    persona: PERSONA,
    voice: config.voiceProfile,
    triggers: ['caine', 'cain', 'kane', 'caín'],
    preset: 'normal',
    lore: [
      'Lo que sabes de tu mundo, ahora que te preguntaron: hay humanos atrapados que no pueden irse y',
      'se "abstraen" si se quiebran. Bubble es tu ayudante pegajoso. La Luna te acosa. El Vacío está',
      'afuera y ni tú sabes qué hay ahí. Contesta con eso, en una o dos frases.',
    ].join(' '),
  },
};

export const DEFAULT_CHARACTER = 'caine';

export function isCharacter(value: string): boolean {
  return value in CHARACTERS;
}

export function characterFor(id: string | null | undefined): Character {
  return CHARACTERS[id ?? ''] ?? CHARACTERS[DEFAULT_CHARACTER];
}

/** "caine, bubble" -> every trigger of every character that exists. */
export function triggersOfAll(): string[] {
  return Object.values(CHARACTERS).flatMap((character) => character.triggers);
}

/** A question about the show's world: only then does the lore enter the prompt. */
const ASKS_ABOUT_WORLD =
  /\b(circo|circus|serie|episodio|cap[ií]tulo|tadc|digital|mundo|abstr\w*|luna|vac[ií]o|bubble|pomni|jax|ragatha|gangle|kinger|zooble|humanos atrapados)\b/i;

/**
 * The per-turn system suffix. Three things go here and nowhere else, because
 * each one is a one-turn nudge that must not accumulate in the history: the
 * preset's length nudge, who is talking, and — only when asked — the lore.
 */
export function turnHint(
  character: Character,
  text: string,
  presetHint: string,
  who?: string,
  notes?: string[],
): string {
  const parts = [presetHint];
  if (character.lore && ASKS_ABOUT_WORLD.test(text)) parts.push(character.lore);
  if (who) parts.push(`Estás hablando con ${who}.`);
  if (notes?.length) parts.push(`Recuerdas de antes: ${notes.join('; ')}.`);
  return parts.join(' ');
}
