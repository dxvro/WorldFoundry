import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// The bundled Node check in install.sh, run under set -euo pipefail with a fake node binary and controlled PATH.
test('install.sh: check_bundled_node distinguishes missing shared libraries (including libatomic.so.1) from other failures', { skip: process.platform === 'win32' }, async () => {
  const script = await readFile(path.join(ROOT, 'installer', 'linux', 'install.sh'), 'utf8');
  const start = script.indexOf('check_bundled_node() {');
  const end = script.indexOf('check_bundled_node "$SRC/node/node"');
  assert.ok(start > 0 && end > start, 'check_bundled_node is in install.sh');
  const part = script.slice(start, end);

  const runCase = async (nodeBody, tools) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'wf-node-check-'));
    try {
      const bin = path.join(dir, 'bin');
      await mkdir(bin);
      for (const tool of tools) {
        await writeFile(path.join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      }
      const fakeNode = path.join(dir, 'node');
      await writeFile(fakeNode, nodeBody, { mode: 0o755 });
      return spawnSync(
        'bash',
        ['-c', `set -euo pipefail\ndie() { printf 'Error: %s\\n' "$*" >&2; exit 1; }\n${part}\nPATH="$2"\ncheck_bundled_node "$1"`, '--', fakeNode, bin],
        { encoding: 'utf8', env: { ...process.env, LC_ALL: 'POSIX' } },
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };

  // Working node: succeeds silently
  const ok = await runCase('#!/bin/sh\nprintf "v22.0.0\\n"\nexit 0\n', ['apt-get']);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, '');
  assert.equal(ok.stderr, '');

  // Missing libatomic.so.1 (also checks LC_ALL=C is passed to node)
  const missingAtomic =
    '#!/bin/sh\n' +
    '[ "${LC_ALL:-}" = "C" ] || { printf "unexpected locale: %s\\n" "${LC_ALL:-}" >&2; exit 127; }\n' +
    'printf "/opt/worldfoundry/node/node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory\\n" >&2\n' +
    'exit 127\n';

  const aptRes = await runCase(missingAtomic, ['apt-get']);
  assert.equal(aptRes.status, 1);
  assert.match(aptRes.stderr, /libatomic\.so\.1/);
  assert.match(aptRes.stderr, /sudo apt-get install libatomic1/);
  assert.doesNotMatch(aptRes.stderr, /sudo dnf install libatomic/);
  assert.doesNotMatch(aptRes.stderr, /glibc-based Linux/);

  const dnfRes = await runCase(missingAtomic, ['dnf']);
  assert.equal(dnfRes.status, 1);
  assert.match(dnfRes.stderr, /libatomic\.so\.1/);
  assert.match(dnfRes.stderr, /sudo dnf install libatomic/);
  assert.doesNotMatch(dnfRes.stderr, /sudo apt-get install libatomic1/);
  assert.doesNotMatch(dnfRes.stderr, /glibc-based Linux/);

  const neitherRes = await runCase(missingAtomic, []);
  assert.equal(neitherRes.status, 1);
  assert.match(neitherRes.stderr, /libatomic\.so\.1/);
  assert.match(neitherRes.stderr, /sudo apt-get install libatomic1/);
  assert.match(neitherRes.stderr, /sudo dnf install libatomic/);
  assert.doesNotMatch(neitherRes.stderr, /glibc-based Linux/);

  // Missing a different shared library: names that library without libatomic instructions
  const otherLib = await runCase(
    '#!/bin/sh\nprintf "/opt/worldfoundry/node/node: error while loading shared libraries: libstdc++.so.6: cannot open shared object file: No such file or directory\\n" >&2\nexit 127\n',
    ['apt-get'],
  );
  assert.equal(otherLib.status, 1);
  assert.match(otherLib.stderr, /libstdc\+\+\.so\.6/);
  assert.doesNotMatch(otherLib.stderr, /libatomic/);
  assert.doesNotMatch(otherLib.stderr, /glibc-based Linux/);

  // Any other failure keeps the original glibc message (also under set -e)
  const muslRes = await runCase(
    '#!/bin/sh\nprintf "Error relocating /opt/worldfoundry/node/node: symbol not found\\n" >&2\nexit 127\n',
    ['apt-get'],
  );
  assert.equal(muslRes.status, 1);
  assert.match(
    muslRes.stderr,
    /The bundled Node executable cannot be started \(a glibc-based Linux is required, e\.g\. Debian, Ubuntu, Fedora; Alpine is not supported\)\./,
  );

  const emptyErrRes = await runCase('#!/bin/sh\nexit 1\n', []);
  assert.equal(emptyErrRes.status, 1);
  assert.match(
    emptyErrRes.stderr,
    /The bundled Node executable cannot be started \(a glibc-based Linux is required, e\.g\. Debian, Ubuntu, Fedora; Alpine is not supported\)\./,
  );
});
