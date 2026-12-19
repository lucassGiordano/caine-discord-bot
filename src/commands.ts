import { SlashCommandBuilder } from 'discord.js';

export const commands = [
  new SlashCommandBuilder()
    .setName('unirse')
    .setDescription('Entra al canal de voz en el que estás')
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('salir')
    .setDescription('Sale del canal de voz y corta la reproducción')
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('decir')
    .setDescription('Reproduce un texto con la voz configurada')
    .addStringOption((option) =>
      option.setName('texto').setDescription('Qué debe decir').setRequired(true).setMaxLength(1000),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('ia')
    .setDescription('Le habla al LLM local y responde en voz alta')
    .addStringOption((option) =>
      option.setName('pregunta').setDescription('Qué le dices').setRequired(true).setMaxLength(1000),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('escuchar')
    .setDescription('Hace que el bot escuche el canal y responda por voz')
    .addStringOption((option) =>
      option
        .setName('modo')
        .setDescription('off: no escucha · mencion: solo si lo nombras · todos: a cualquiera')
        .setRequired(true)
        .addChoices(
          { name: 'off', value: 'off' },
          { name: 'mencion', value: 'mencion' },
          { name: 'todos', value: 'todos' },
        ),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('voz')
    .setDescription('Cambia el perfil de voz de VoiceStudio')
    .addStringOption((option) =>
      option.setName('perfil').setDescription('Nombre o ID del perfil (por defecto CAINE)').setRequired(true),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('modo')
    .setDescription('Elige el equilibrio entre velocidad y calidad de la respuesta')
    .addStringOption((option) =>
      option
        .setName('perfil')
        .setDescription('rapido: responde ya · normal: equilibrado · calidad: se toma su tiempo')
        .setRequired(true)
        .addChoices(
          { name: 'rápido', value: 'rapido' },
          { name: 'normal', value: 'normal' },
          { name: 'calidad', value: 'calidad' },
        ),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('personaje')
    .setDescription('Cambia el personaje con el que habla el bot')
    .addStringOption((option) =>
      option.setName('nombre').setDescription('Personaje (caine, ...)').setRequired(true).setMaxLength(40),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('recordar')
    .setDescription('Guarda algo que el bot debe recordar en este servidor')
    .addStringOption((option) =>
      option.setName('nota').setDescription('Ej: a Aaron le gusta el helado de pistacho').setRequired(true).setMaxLength(200),
    )
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('notas')
    .setDescription('Muestra lo que el bot recuerda de este servidor')
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('olvidar')
    .setDescription('Borra la memoria de la conversación en este canal')
    .setDMPermission(false),
  new SlashCommandBuilder()
    .setName('estado')
    .setDescription('Comprueba VoiceStudio y Ollama')
    .setDMPermission(false),
].map((command) => command.toJSON());

export const commandNames = commands.map((command) => command.name);
