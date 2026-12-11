// Stand-in for TerrariaServer: reads -config, prints the ready line, a join and a leave, and saves on "exit".
import { appendFileSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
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
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (line.trim() === 'busy') busy = true;
  if (line.trim() === 'save') {
    mkdirSync(path.dirname(config.world), { recursive: true });
    writeFileSync(config.world, 'saved');
    if (busy) {
      // a few MB that grow without a pause: no copy of them can finish between two writes. A timer of a few
      // milliseconds was not enough on a slow CI machine, whose timers fired late enough for a copy to slip through.
      const chunk = Buffer.alloc(64 * 1024, 7);
      // the time of every write moves on by itself: file systems with a coarse clock (a few ms on Linux runners)
      // would otherwise give two writes the same time, and a quick copy between them would look unchanged
      let tick = Date.now();
      const grow = () => {
        if (statSync(config.world).size > 4 * 1024 * 1024) writeFileSync(config.world, 'saved');
        appendFileSync(config.world, chunk);
        tick += 10;
        utimesSync(config.world, new Date(tick), new Date(tick));
        setImmediate(grow);
      };
      setImmediate(grow);
    }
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
