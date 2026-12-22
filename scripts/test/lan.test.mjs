// The address logic of the installers (installer/common/lan.mjs) must give the same result as that of the application
// (packages/backend/src/lib/network.ts, test: packages/backend/test/network.test.ts): both read scripts/test/lan-cases.json.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { detectAddresses, formatText, isVirtualInterface, resolvePort } from '../../installer/common/lan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAN = path.join(HERE, '..', '..', 'installer', 'common', 'lan.mjs');
const cases = JSON.parse(await readFile(path.join(HERE, 'lan-cases.json'), 'utf8'));

let dir;
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'cm-lan-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

for (const testCase of cases) {
  test(`Addresses: ${testCase.name}`, () => {
    const found = detectAddresses(testCase.interfaces);
    assert.deepEqual(
      found.lan.map((entry) => [entry.address, entry.interfaceName, entry.private]),
      testCase.lan,
    );
    assert.deepEqual(
      found.virtual.map((entry) => [entry.address, entry.interfaceName, entry.private]),
      testCase.virtual,
    );
  });
}

test('Adapter names: virtual ones are recognised, ordinary ones are not', () => {
  for (const name of ['vEthernet (WSL)', 'docker0', 'br-abc', 'virbr0', 'VMware Network Adapter VMnet1', 'Tailscale', 'ZeroTier One', 'wg0', 'tun0', 'utun3']) {
    assert.equal(isVirtualInterface(name), true, name);
  }
  for (const name of ['Ethernet', 'Ethernet 2', 'WLAN', 'eth0', 'enp3s0', 'wlan0', 'en0']) assert.equal(isVirtualInterface(name), false, name);
});

test('Text: LAN addresses, host name and the virtual adapters separately, ASCII only', () => {
  const text = formatText(detectAddresses(cases[0].interfaces), 3000, 'MCPC');
  assert.match(text, /http:\/\/192\.168\.178\.20:3000/);
  assert.match(text, /http:\/\/MCPC:3000 {3}\(host name\)/);
  assert.match(text, /VPN\/virtual adapters/);
  assert.match(text, /http:\/\/172\.28\.16\.1:3000 {3}\[vEthernet/);
  assert.match(formatText({ lan: [], virtual: [] }, 3000, 'PC'), /no network address/);
  assert.doesNotMatch(formatText({ lan: [], virtual: [{ address: '10.0.0.1', interfaceName: 'Ethernet (Café)', private: true }] }, 1, 'PC'), /[^\x00-\x7f]/);
});

test('Port: --port before network.json before configuration before 3000', async () => {
  const data = path.join(dir, 'data');
  await mkdir(data, { recursive: true });
  const config = path.join(dir, 'worldfoundry.env');
  assert.equal(resolvePort({}), 3000);
  await writeFile(config, "PORT='4000'\n");
  assert.equal(resolvePort({ config }), 4000);
  await writeFile(path.join(data, 'network.json'), JSON.stringify({ host: '0.0.0.0', port: 4100 }));
  assert.equal(resolvePort({ config, dataDir: data }), 4100);
  assert.equal(resolvePort({ config, dataDir: data, port: '4200' }), 4200);
  await writeFile(path.join(data, 'network.json'), 'broken');
  assert.equal(resolvePort({ config, dataDir: data }), 4000);
});

test('Command line: --json, --text and --probe use the port of the application', async () => {
  const data = path.join(dir, 'data');
  await mkdir(data, { recursive: true });
  const config = path.join(dir, 'cli.env');
  await writeFile(config, `PORT='3000'\nDATA_DIR='${data}'\n`);
  await writeFile(path.join(data, 'network.json'), JSON.stringify({ host: '0.0.0.0', port: 4300, probeHost: '127.0.0.1' }));
  const run = (...args) => spawnSync(process.execPath, [LAN, '--data-dir', data, '--config', config, ...args], { encoding: 'utf8' });
  const json = run('--json');
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.port, 4300);
  assert.ok(Array.isArray(parsed.lan) && Array.isArray(parsed.virtual));
  assert.ok(parsed.lan.every((entry) => entry.url === `http://${entry.address}:4300`));
  const text = run('--text');
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /:4300/);
  const probe = run('--probe');
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), 'http://127.0.0.1:4300');
});

// install.sh calls it as root, and everything that runs as the application's user can write to the data folder. A program
// of its own with a time limit, because a named pipe would stop the tests as well.
test('Command line: network.json is only read as a small regular file, the data folder may be a link', { skip: process.platform === 'win32' ? 'POSIX only' : false }, async () => {
  const data = path.join(dir, 'untrusted');
  const file = path.join(data, 'network.json');
  await mkdir(data);
  await symlink(data, path.join(dir, 'data-link'));
  const config = path.join(dir, 'untrusted.env');
  await writeFile(config, `PORT='3000'\nDATA_DIR='${path.join(dir, 'data-link')}'\n`);
  const good = { host: '0.0.0.0', port: 4400, probeHost: '127.0.0.1' };
  const ports = () =>
    ['--json', '--probe'].map((mode) => {
      const result = spawnSync(process.execPath, [LAN, '--data-dir', path.join(dir, 'data-link'), '--config', config, mode], { encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' });
      assert.equal(result.status, 0, `${mode} ${result.signal} ${result.stderr}`);
      return mode === '--json' ? JSON.parse(result.stdout).port : Number(new URL(result.stdout.trim()).port);
    });
  await writeFile(file, JSON.stringify(good));
  assert.deepEqual(ports(), [4400, 4400]);
  await writeFile(file, JSON.stringify({ ...good, padding: 'x'.repeat(100_000) }));
  assert.deepEqual(ports(), [3000, 3000], 'too large');
  await rm(file);
  await writeFile(path.join(dir, 'elsewhere.json'), JSON.stringify(good));
  await symlink(path.join(dir, 'elsewhere.json'), file);
  assert.deepEqual(ports(), [3000, 3000], 'link');
  await rm(file);
  execFileSync('mkfifo', [file]);
  assert.deepEqual(ports(), [3000, 3000], 'named pipe');
});
