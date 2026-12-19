/**
 * Lists the servers the bot is in, with the id each one needs for
 * `bun run register --guild=<id>`.
 *
 *   bun run guilds
 *
 * The bot is single-instance and single-GPU: two servers can share it, but a
 * conversation in each one at the same time queues — the 12B and the TTS are
 * the same two engines for everybody.
 */
import { Client, Events, GatewayIntentBits } from 'discord.js';
import { config } from '../src/config';

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, (ready) => {
  console.log(`${ready.user.tag} está en ${client.guilds.cache.size} servidor(es):`);
  for (const guild of client.guilds.cache.values()) {
    console.log(`  ${guild.id}  ${guild.name}`);
  }
  void client.destroy();
});

void client.login(config.discordToken);
