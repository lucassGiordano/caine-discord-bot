import { REST, Routes } from 'discord.js';
import { commandNames, commands } from '../src/commands';

const token = process.env.DISCORD_TOKEN?.trim();
const clientId = process.env.DISCORD_CLIENT_ID?.trim();
// `bun run register --guild=<id>` registers in one server without editing .env:
// that is the fast path when testing in a second server (global commands can
// take an hour to show up).
const guildArg = process.argv.slice(2).find((value) => value.startsWith('--guild='))?.slice(8);
const guildId = guildArg || process.env.DISCORD_GUILD_ID?.trim();

if (!token || !clientId) {
  console.error('Falta DISCORD_TOKEN o DISCORD_CLIENT_ID en .env');
  process.exit(1);
}

const rest = new REST().setToken(token);

const route = guildId
  ? Routes.applicationGuildCommands(clientId, guildId)
  : Routes.applicationCommands(clientId);

await rest.put(route, { body: commands });
console.log(`Registrados ${commands.length} comandos (${commandNames.join(', ')}) en ${guildId ? `el servidor ${guildId}` : 'global'}.`);
