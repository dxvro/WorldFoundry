import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { assertAllowedUrl } from '../lib/download.mjs';
import { collectFrontendPackages, formatNotices } from '../lib/notices.mjs';
import { machineMatches, readMachine } from '../lib/native.mjs';
import { WINSW } from '../lib/pins.mjs';
import { findNonAsciiPaths, isPrunableDirName, lockEntry, npmPlatformFlags, pruneNodeModules, unhoistedPackages } from '../lib/stage.mjs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { getTarget, TARGET_NAMES, unitForTarget } from '../lib/targets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('README: names the current version and what is new in it', async () => {
  const { version } = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const [major, minor] = version.split('.');
  const readme = await readFile(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes(`(${major}.${minor}.x)`), `The status in README.md does not name version ${major}.${minor}.x`);
  assert.ok(readme.split(/\r?\n/).includes(`## New in ${major}.${minor}`), `README.md has no section "New in ${major}.${minor}"`);
});

test('Download: https only and allowed hosts only (redirects too)', () => {
  assert.doesNotThrow(() => assertAllowedUrl('https://nodejs.org/dist/index.json', ['nodejs.org']));
  assert.doesNotThrow(() => assertAllowedUrl('https://release-assets.githubusercontent.com/x', ['github.com', 'githubusercontent.com']));
  assert.throws(() => assertAllowedUrl('http://nodejs.org/dist/index.json', ['nodejs.org']), /Only https/);
  assert.throws(() => assertAllowedUrl('https://evil.example.com/node.zip', ['nodejs.org']), /not allowed/);
  assert.throws(() => assertAllowedUrl('https://nodejs.org.evil.com/x', ['nodejs.org']), /not allowed/);
  assert.throws(() => assertAllowedUrl('https://notnodejs.org/x', ['nodejs.org']), /not allowed/);
});

test('Native library: ELF and PE headers', () => {
  const elf = Buffer.alloc(64);
  elf.write('\x7fELF', 0, 'latin1');
  elf[5] = 1;
  elf.writeUInt16LE(0xb7, 18);
  assert.deepEqual(readMachine(elf), { format: 'elf', value: 0xb7 });
  assert.equal(machineMatches(readMachine(elf), getTarget('linux-arm64').machine), true);
  assert.equal(machineMatches(readMachine(elf), getTarget('linux-x64').machine), false);

  const pe = Buffer.alloc(256);
  pe.write('MZ', 0, 'latin1');
  pe.writeUInt32LE(0x80, 0x3c);
  pe.writeUInt32LE(0x00004550, 0x80);
  pe.writeUInt16LE(0x8664, 0x84);
  assert.equal(machineMatches(readMachine(pe), getTarget('win-x64').machine), true);
  assert.equal(readMachine(Buffer.from('nothing')), null);
});

test('npm platform options for the target system', () => {
  assert.deepEqual(npmPlatformFlags(getTarget('linux-arm64')), ['--os=linux', '--cpu=arm64', '--libc=glibc']);
  assert.deepEqual(npmPlatformFlags(getTarget('win-x64')), ['--os=win32', '--cpu=x64']);
});

test('package-lock.json contains the libsql platform package with a checksum for every target', async () => {
  const lock = JSON.parse(await readFile(path.join(ROOT, 'package-lock.json'), 'utf8'));
  for (const name of TARGET_NAMES) {
    const entry = lockEntry(lock, getTarget(name).libsql);
    assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\//);
    assert.match(entry.integrity, /^sha512-/);
  }
  assert.throws(() => lockEntry(lock, '@libsql/does-not-exist'), /package-lock\.json/);
});

test('WinSW is pinned: version, https, SHA-256', () => {
  assert.match(WINSW.version, /^\d+\.\d+\.\d+$/);
  assert.match(WINSW.url, /^https:\/\/github\.com\/winsw\/winsw\/releases\/download\/v/);
  assert.match(WINSW.sha256, /^[0-9a-f]{64}$/);
  assert.ok(WINSW.url.includes(WINSW.version));
});

test('Notices file: lists components and license texts', () => {
  const text = formatNotices({
    productName: 'Test',
    packages: [
      { name: 'zod', version: '4.0.0', license: 'MIT', text: 'MIT text' },
      { name: 'without', version: '1', license: 'ISC', text: '' },
    ],
    extras: [{ name: 'Node.js', version: 'v26.13.0', license: 'MIT', text: 'Node license' }],
  });
  for (const part of ['zod 4.0.0 (MIT)', 'MIT text', 'Node license', 'Eclipse Temurin', 'does not ship a license text']) assert.ok(text.includes(part), part);
});

test('Notices file: contains the bundled frontend dependencies', async () => {
  const names = (await collectFrontendPackages(ROOT)).map((item) => item.name);
  for (const name of ['react', 'react-dom', 'scheduler', 'lucide-react', '@fontsource-variable/jetbrains-mono']) assert.ok(names.includes(name), name);
});

test('License: the repository ships the GPL-3.0 text', async () => {
  const text = await readFile(path.join(ROOT, 'LICENSE'), 'utf8');
  assert.match(text, /GNU GENERAL PUBLIC LICENSE\s+Version 3, 29 June 2007/);
  for (const file of ['package.json', 'packages/backend/package.json', 'packages/frontend/package.json']) {
    assert.equal(JSON.parse(await readFile(path.join(ROOT, file), 'utf8')).license, 'GPL-3.0-only', file);
  }
});

test('Scripts: syntax check with bash -n', (t) => {
  if (spawnSync('bash', ['--version']).status !== 0) return t.skip('bash not available');
  for (const file of ['install.sh', 'uninstall.sh']) {
    const result = spawnSync('bash', ['-n', path.join(ROOT, 'installer', 'linux', file)], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${file}: ${result.stderr}`);
  }
});

test('Service configuration: WinSW settings for a clean shutdown', async () => {
  const xml = (await readFile(path.join(ROOT, 'installer', 'windows', 'worldfoundry-service.xml'), 'utf8')).replace(/\r\n/g, '\n');
  const seconds = Number(/<stoptimeout>(\d+) sec<\/stoptimeout>/.exec(xml)?.[1]);
  assert.ok(seconds >= 160, `stoptimeout ${seconds}`);
  assert.match(xml, /<stopparentprocessfirst>true<\/stopparentprocessfirst>/);
  assert.match(xml, /@DATADIR@\\worldfoundry\.env/);
  assert.ok(!/[^\x00-\x7f]/.test(xml), 'ASCII only, because the installer edits the file as ANSI');
});

test('systemd unit: shutdown and hardening', async () => {
  const unit = (await readFile(path.join(ROOT, 'installer', 'linux', 'worldfoundry.service'), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(unit, /^TimeoutStopSec=180$/m);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^KillMode=mixed$/m);
  assert.ok(!/^MemoryDenyWriteExecute=(true|yes)/m.test(unit), 'MemoryDenyWriteExecute would break Java');
  assert.match(unit, /^NoNewPrivileges=true$/m);
  // SteamCMD is a 32-bit program; "native" alone kills it with SIGSYS (exit code 159, "Bad system call")
  assert.match(unit, /^SystemCallArchitectures=native x86$/m);
  assert.equal(unitForTarget(unit, getTarget('linux-x64')), unit);
  const arm = unitForTarget(unit, getTarget('linux-arm64'));
  assert.match(arm, /^SystemCallArchitectures=native$/m);
  assert.doesNotMatch(arm, /native x86/);
});

test('node_modules: test folders are removed, special characters in paths are found', async () => {
  assert.equal(isPrunableDirName('test'), true);
  assert.equal(isPrunableDirName('dist'), false);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'cm-prune-'));
  try {
    await mkdir(path.join(dir, 'package', 'test', 'fixtures', 'snow ☃'), { recursive: true });
    await mkdir(path.join(dir, 'package', 'lib'), { recursive: true });
    await writeFile(path.join(dir, 'package', 'lib', 'index.js'), '');
    assert.deepEqual((await findNonAsciiPaths(dir)).length, 1);
    assert.equal(await pruneNodeModules(dir), 1);
    assert.deepEqual(await findNonAsciiPaths(dir), []);
    assert.ok((await readFile(path.join(dir, 'package', 'lib', 'index.js'), 'utf8')) === '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Test machine deployment: valid bash, a target is required, the first install opens the firewall', async () => {
  const script = path.join(ROOT, 'scripts', 'deploy-vm.sh');
  const check = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  if (check.error === undefined) assert.equal(check.status, 0, check.stderr);
  const missing = spawnSync('bash', [script], { encoding: 'utf8' });
  if (missing.error === undefined) {
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /deploy-vm\.sh <user@host>/);
  }
  const text = await readFile(script, 'utf8');
  assert.match(text, /if \[ -d \/opt\/worldfoundry \]; then FIRST=''; else FIRST='--open-firewall'; fi/);
  assert.match(text, /ssh -t /, 'sudo needs a terminal on the remote side');
  // the command for the machine: no empty argument without options (install.sh rejects it), options passed on.
  // Runs where ssh and scp can be replaced through PATH (Linux, macOS); Windows only checks the syntax above.
  if (process.platform !== 'win32') {
  const bin = await mkdtemp(path.join(os.tmpdir(), 'wf-deploy-'));
  try {
    await writeFile(path.join(bin, 'ssh'), '#!/bin/sh\nshift 2\nprintf "%s\\n" "$1" | grep "sudo ./install.sh"\n', { mode: 0o755 });
    await writeFile(path.join(bin, 'scp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await mkdir(path.join(ROOT, 'release'), { recursive: true });
    const archive = path.join(ROOT, 'release', `worldfoundry-${JSON.parse(await readFile(path.join(ROOT, 'packages', 'backend', 'package.json'), 'utf8')).version}-linux-x64.tar.gz`);
    const existed = spawnSync('test', ['-f', archive]).status === 0;
    if (!existed) await writeFile(archive, '');
    try {
      const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
      const plain = spawnSync('bash', [script, 'u@h', '--skip-build'], { encoding: 'utf8', env });
      if (plain.error === undefined) assert.match(plain.stdout, /^sudo \.\/install\.sh \$FIRST$/m, plain.stderr);
      const extra = spawnSync('bash', [script, 'u@h', '--skip-build', '--', '--port', '8080'], { encoding: 'utf8', env });
      if (extra.error === undefined) assert.match(extra.stdout, /^sudo \.\/install\.sh \$FIRST --port 8080$/m, extra.stderr);
    } finally {
      if (!existed) await rm(archive, { force: true });
    }
  } finally {
    await rm(bin, { recursive: true, force: true });
  }
  }
  // no address of any particular machine is written into the script
  assert.doesNotMatch(text, /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
});

// The part of install.sh that installs the 32-bit libraries of SteamCMD, run with a fake apt-get and dpkg-query
test('install.sh: installs lib32gcc-s1 and libvulkan1 for SteamCMD and Proton once, retries after a package list update, never fails the install', { skip: process.platform === 'win32' }, async () => {
  const script = await readFile(path.join(ROOT, 'installer', 'linux', 'install.sh'), 'utf8');
  const start = script.indexOf('steam_note=""');
  const end = script.indexOf('if [ "$STEAM_LIBS" -eq 1 ]; then install_steam_libs; fi');
  assert.ok(start > 0 && end > start, 'the SteamCMD part is in install.sh');
  assert.match(script, /--no-steam-libs/);
  const part = script.slice(start, end);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-steamlibs-'));
  try {
    const bin = path.join(dir, 'bin');
    await mkdir(bin);
    // dpkg-query says "installed" once the marker exists; apt-get logs its calls and fails the first install (empty lists)
    await writeFile(path.join(bin, 'dpkg-query'), `#!/bin/sh\n[ -f "${dir}/installed" ] && printf 'install ok installed' || exit 1\n`, { mode: 0o755 });
    await writeFile(
      path.join(bin, 'apt-get'),
      `#!/bin/sh\necho "$*" >>"${dir}/calls"\ncase "$*" in *update*) touch "${dir}/updated"; exit 0;; esac\n[ "$FAKE_APT" = broken ] && exit 100\n[ -f "${dir}/updated" ] || exit 100\ntouch "${dir}/installed"\n`,
      { mode: 0o755 },
    );
    const run = (env) =>
      spawnSync('bash', ['-c', `set -euo pipefail\ninfo() { printf '%s\\n' "$*"; }\nmachine_target=linux-x64\n${part}\ninstall_steam_libs\nprintf 'NOTE:%s\\n' "$steam_note"`], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin`, ...env },
      });
    const first = run({});
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /NOTE:Libraries for SteamCMD and Proton installed \(lib32gcc-s1 libvulkan1\)\./);
    const calls = (await readFile(path.join(dir, 'calls'), 'utf8')).trim().split('\n');
    assert.equal(calls.length, 3, calls.join(' | '));
    assert.match(calls[0] ?? '', /install -y -q --no-install-recommends lib32gcc-s1 libvulkan1/);
    assert.match(calls[1] ?? '', /update/);
    // present: nothing to do, nothing to say
    const again = run({});
    assert.equal(again.status, 0);
    assert.match(again.stdout, /^NOTE:$/m);
    // apt cannot install it: the installation goes on and the summary names the command
    await rm(path.join(dir, 'installed'));
    const broken = run({ FAKE_APT: 'broken' });
    assert.equal(broken.status, 0, broken.stderr);
    assert.match(broken.stdout, /NOTE:The libraries for SteamCMD and Proton could not be installed\. Steam game servers need them: sudo apt install lib32gcc-s1 libvulkan1/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('every runtime dependency of the backend is hoisted, so the package contains it', async () => {
  const lock = JSON.parse(await readFile(new URL('../../package-lock.json', import.meta.url), 'utf8'));
  assert.deepEqual(unhoistedPackages(lock), []);
  const nested = 'packages/backend/node_modules/@fastify/static';
  assert.deepEqual(unhoistedPackages({ packages: { [nested]: {}, 'packages/backend/node_modules/typescript': { dev: true }, 'node_modules/fastify': {} } }), [nested]);
});
