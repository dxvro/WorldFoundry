// Stand-in for AstroServer.exe behind Proton's Wine: started as `wine AstroServer.exe`, it reads its ini files below the
// working folder, serves the console to one client at a time and answers in pieces. Commands without an answer stay silent.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';

const saved = path.join(process.cwd(), 'Astro', 'Saved');
const settingsFile = path.join(saved, 'Config', 'WindowsServer', 'AstroServerSettings.ini');
const read = (file) => {
  const bytes = readFileSync(file);
  return bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le', 2) : bytes.toString('utf8');
};
const settings = read(settingsFile);
const engine = read(path.join(saved, 'Config', 'WindowsServer', 'Engine.ini'));
const value = (text, key) => new RegExp(`^${key}=(.*)$`, 'm').exec(text)?.[1]?.replace(/^"(.*)"$/, '$1');
const port = Number(value(engine, 'Port'));
const commands = [];
const record = () => writeFileSync('fake-astroneer.json', JSON.stringify({ argv: process.argv.slice(2), port, commands, env: { WINEPREFIX: process.env.WINEPREFIX, HOME: process.env.HOME } }));
record();
// the real server ends as well when it cannot register
if (!/^\d+\.\d+\.\d+\.\d+$/.test(value(settings, 'PublicIP') ?? '')) process.exit(1);
console.log(`Fake Astroneer server, console password ${value(settings, 'ConsolePassword')}`);

let players = [
  { playerGuid: '111', playerCategory: 'Owner', playerName: 'Bob', inGame: true, index: 0 },
  { playerGuid: '222', playerCategory: 'Unlisted', playerName: 'Alice Smith', inGame: true, index: 1 },
  { playerGuid: '333', playerCategory: 'Unlisted', playerName: 'Carl', inGame: false, index: 2 },
];
const answers = {
  DSServerStatistics: () => ({ build: '1.35.0.0', ownerName: 'Bob', maxInGamePlayers: Number(value(settings, 'MaximumPlayerCount')), playersInGame: 2, saveGameName: value(settings, 'ActiveSaveFileDescriptiveName'), serverName: value(settings, 'ServerName'), serverURL: `${value(settings, 'PublicIP')}:${port}`, averageFPS: 30 }),
  DSListPlayers: () => ({ playerInfo: players }),
  DSKickPlayerGuid: (guid) => {
    players = players.map((player) => (player.playerGuid === guid ? { ...player, inGame: false } : player));
    return { status: true, message: '' };
  },
  DSSaveGame: () => {
    mkdirSync(path.join(saved, 'SaveGames'), { recursive: true });
    writeFileSync(path.join(saved, 'SaveGames', `${value(settings, 'ActiveSaveFileDescriptiveName')}$2026.12.24-18.30.00.savegame`), 'world');
    return null;
  },
  // like the real server, it writes its settings back when it stops
  DSServerShutdown: () => {
    writeFileSync(settingsFile, `${settings.trimEnd()}\nServerGuid=0123ABCD\nPlayerProperties=(PlayerGuid="111")\nPlayerProperties=(PlayerGuid="222")\n`);
    setTimeout(() => process.exit(0), 30);
    return null;
  },
};

const waiting = [];
let current = null;
const serveNext = () => {
  if (current !== null) return;
  current = waiting.shift() ?? null;
  if (current === null) return;
  const socket = current;
  let text = '';
  let authorised = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    text += chunk;
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n')) {
      const line = text.slice(0, at);
      text = text.slice(at + 1);
      if (!authorised) {
        if (line !== value(settings, 'ConsolePassword')) return void socket.destroy();
        authorised = true;
        continue;
      }
      const [verb, ...rest] = line.split(' ');
      if (verb !== 'DSServerStatistics' && verb !== 'DSListPlayers') {
        commands.push(line);
        record();
      }
      const answer = answers[verb]?.(rest.join(' ')) ?? null;
      if (answer === null) continue;
      const json = `${JSON.stringify(answer)}\r\n`;
      socket.write(json.slice(0, 10));
      setTimeout(() => socket.write(json.slice(10)), 20);
    }
  });
  const gone = () => {
    if (current !== socket) return;
    current = null;
    serveNext();
  };
  socket.on('close', gone);
  if (socket.destroyed) gone();
  else socket.resume();
};
setTimeout(() => {
  net
    .createServer({ pauseOnConnect: true }, (socket) => {
      socket.on('error', () => undefined);
      waiting.push(socket);
      serveNext();
    })
    .listen(Number(value(settings, 'ConsolePort')), '127.0.0.1');
}, 30);
// a signal does not reach the game under Wine
process.on('SIGINT', () => console.log('SIGINT ignored'));
setInterval(() => undefined, 1000);
