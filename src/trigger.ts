/** Lowercase without accents, so "CAÍNE" matches the trigger word. */
export function normalize(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

/** Levenshtein distance, iterative with two rows. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * Whether a transcription names the bot.
 *
 * Whisper spells the name however it sounds: the same "CAINE" came back as
 * "Cain", "Kane" and even "Game" and "reina" in real calls. An exact
 * substring list silently swallowed those, so compare phonetically: any token
 * within two edits of the name counts, and a name fused with a neighbour
 * ("Checaine") is caught on its prefix/suffix.
 */
export function mentionsTrigger(text: string, triggerWord: string): boolean {
  return mentionsAny(text, [triggerWord]);
}

/** Any of several names counts: a character can be called several ways. */
export function mentionsAny(text: string, triggerWords: string[]): boolean {
  const flat = normalize(text);
  for (const triggerWord of triggerWords) {
    const target = normalize(triggerWord);
    if (!target) continue;
    if (flat.includes(target)) return true;

    const tolerance = target.length >= 5 ? 2 : 1;
    for (const token of flat.split(/[^a-z]+/).filter(Boolean)) {
      if (editDistance(token, target) <= tolerance) return true;
      if (token.length > target.length) {
        if (editDistance(token.slice(0, target.length), target) <= 1) return true;
        if (editDistance(token.slice(-target.length), target) <= 1) return true;
      }
    }
  }
  return false;
}
