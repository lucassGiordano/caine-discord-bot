import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { config } from './config';
import type { ChatMessage } from './ollama';

/**
 * Everything the bot should still remember tomorrow.
 *
 * Before this, every restart turned Caine into a stranger: the mode, the
 * character, the voice and the conversation lived only in memory. A voice bot
 * that forgets who called it an idiot five minutes ago is not a character,
 * it is a form.
 *
 * The file is small on purpose (settings, a few notes per guild, the last
 * turns of each channel). It is written debounced, because a chatty channel
 * would otherwise rewrite it on every single message.
 */
export interface GuildState {
  preset?: string;
  character?: string;
  voice?: string;
  listen?: string;
  /** Things worth remembering about this guild, set with `/recordar`. */
  notes: string[];
}

interface Persisted {
  version: number;
  guilds: Record<string, GuildState>;
  history: Record<string, ChatMessage[]>;
}

const EMPTY: Persisted = { version: 1, guilds: {}, history: {} };

let data: Persisted = EMPTY;
let saveTimer: ReturnType<typeof setTimeout> | null = null;

export function loadState(): void {
  if (!existsSync(config.statePath)) return;
  try {
    const parsed = JSON.parse(readFileSync(config.statePath, 'utf8')) as Persisted;
    if (parsed.version !== 1) return;
    data = { version: 1, guilds: parsed.guilds ?? {}, history: parsed.history ?? {} };
  } catch (error) {
    // A corrupt file must not stop the bot from starting; it only costs memory.
    console.warn(`[estado] no pude leer ${config.statePath}: ${(error as Error).message}`);
  }
}

function flush(): void {
  try {
    mkdirSync(dirname(config.statePath), { recursive: true });
    writeFileSync(config.statePath, JSON.stringify(data, null, 2), 'utf8');
  } catch (error) {
    console.warn(`[estado] no pude guardar: ${(error as Error).message}`);
  }
}

export function saveState(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    flush();
  }, 1500);
}

/** Flush on shutdown: a killed process should not lose the last turn. */
export function flushState(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  flush();
}

export function guildState(guildId: string): GuildState {  data.guilds[guildId] ??= { notes: [] };
  data.guilds[guildId].notes ??= [];
  return data.guilds[guildId];
}

export function setGuild<K extends keyof GuildState>(guildId: string, key: K, value: GuildState[K]): void {
  const state = guildState(guildId);
  state[key] = value;
  saveState();
}

export function addNote(guildId: string, note: string, limit = 5): void {
  const state = guildState(guildId);
  state.notes.push(note.slice(0, 200));
  if (state.notes.length > limit) state.notes.splice(0, state.notes.length - limit);
  saveState();
}

export function clearNotes(guildId: string): void {
  guildState(guildId).notes = [];
  saveState();
}

export function historySnapshot(): Record<string, ChatMessage[]> {
  return data.history;
}

/** Everything saved, for the boot-time hydration. */
export function guildEntries(): Array<[string, GuildState]> {
  return Object.entries(data.guilds);
}

export function saveHistory(channelId: string, messages: ChatMessage[]): void {
  data.history[channelId] = messages;
  saveState();
}

export function dropHistory(channelId: string): void {
  delete data.history[channelId];
  saveState();
}
