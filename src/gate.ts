/**
 * The rules for a phrase that arrives while another answer exists.
 *
 * These three decisions decide whether a live call feels responsive or deaf, and
 * they cannot be exercised without a voice in the channel: a double answer or a
 * lost phrase would only show up mid-conversation. Keeping them here, pure and
 * with no Discord imports, lets `bun run smoke` cover them.
 */

/** What to do with a new phrase when the guild is already answering. */
export type BusyDecision = 'replace' | 'queue';

export function decideWhileBusy(hasSounded: boolean): BusyDecision {
  // Nothing audible yet: the pending answer exists only in this process, so
  // replacing it costs the listener nothing and the new phrase is the one they
  // want answered. Once something sounded, the answer is real and the phrase
  // waits instead of cutting it mid-sentence.
  return hasSounded ? 'queue' : 'replace';
}

/**
 * A one-slot buffer, newest wins.
 *
 * `take()` is destructive on purpose: a phrase must be answered once. A `peek`
 * followed by a `clear` somewhere else is how the same sentence gets spoken
 * twice, which is exactly the bug this type exists to make impossible.
 */
export class PendingPhrases<T> {
  private readonly items = new Map<string, T>();

  offer(guildId: string, item: T): void {
    this.items.set(guildId, item);
  }

  take(guildId: string): T | undefined {
    const item = this.items.get(guildId);
    if (item !== undefined) this.items.delete(guildId);
    return item;
  }

  has(guildId: string): boolean {
    return this.items.has(guildId);
  }

  clear(guildId: string): void {
    this.items.delete(guildId);
  }
}
