// https://docs.discord.com/developers/interactions/application-commands: type 1 is a slash command, option type 3 a text
const serverOption = {
  type: 3,
  name: 'server',
  description: 'Name of the server',
  required: true,
  autocomplete: true,
  max_length: 100,
};

const command = (name: string, description: string, options: readonly unknown[] = [serverOption]): unknown => ({ type: 1, name, description, options });

export const COMMANDS: readonly unknown[] = [
  command('servers', 'List your game servers', []),
  command('status', 'Show how a game server is doing'),
  command('start', 'Start a game server'),
  command('stop', 'Stop a game server'),
  command('restart', 'Restart a game server'),
];
