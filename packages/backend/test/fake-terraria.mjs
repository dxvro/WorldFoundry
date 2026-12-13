// Stand-in for TerrariaServer: reads -config, prints the ready line, a join and a leave, and saves on "exit".
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
writeFileSync('fake-terraria-args.json', JSON.stringify(args));
const config = Object.fromEntries(readFileSync(args[args.indexOf('-config') + 1], 'utf8').split('\n').filter((line) => line.includes('=')).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
writeFileSync('fake-terraria-config.json', JSON.stringify(config));
console.log('Terraria Server v1.4.5.8');
setTimeout(() => {
  console.log('Server started');
  console.log('Guide has joined.');
  console.log('Merchant has left.');
}, 30);
// "busy" makes every later "save" keep writing the world, like an autosave that never ends (backup retry tests)
let busy = false;
let growing = false;
// The world is large and cannot be compressed, so a copy takes far longer than this process can go without computing
// time on a busy CI machine. With a small file a copy fitted between two writes now and then, and was rightly "ok".
const BASE = 12 * 1024 * 1024;
const keepWriting = () => {
  if (growing) return;
  growing = true;
  writeFileSync(config.world, randomBytes(BASE));
  const chunk = Buffer.alloc(64 * 1024, 7);
  // the time of every write moves on by itself, ahead of the clock: file systems with a coarse clock (a few ms on
  // Linux runners) would otherwise give two writes the same time
  let tick = Date.now() + 60_000;
  const grow = () => {
    if (statSync(config.world).size > BASE + 4 * 1024 * 1024) truncateSync(config.world, BASE);
    appendFileSync(config.world, chunk);
    tick += 10;
    utimesSync(config.world, new Date(tick), new Date(tick));
    setImmediate(grow);
  };
  setImmediate(grow);
};
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === 'busy') busy = true;
  if (line.trim() === 'save') {
    mkdirSync(path.dirname(config.world), { recursive: true });
    if (busy) keepWriting();
    else writeFileSync(config.world, 'saved');
    console.log('Saving world data: 100%');
  }
  if (line.trim() === 'exit') {
    mkdirSync(path.dirname(config.world), { recursive: true });
    writeFileSync(config.world, 'world');
    console.log('Saving world data: 100%');
    process.exit(0);
  }
  console.log(`: ${line}`);
});
