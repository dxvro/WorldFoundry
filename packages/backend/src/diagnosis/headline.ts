import type { DiagnosisCause, DiagnosisCode, DiagnosisParams } from './types.js';

// One line per cause for notifications, which are English text. The interface has its own wording (i18n, diagnosis).
const HEADLINES: Record<DiagnosisCode, (p: DiagnosisParams) => string> = {
  'memory-heap': () => 'The server ran out of memory.',
  'memory-limit': (p) => `The server needed more memory than its limit of ${p['mb']} MB.`,
  'memory-system': () => 'The computer does not have enough free memory for this server.',
  'disk-full': () => 'The disk is full.',
  'port-in-use': (p) => (p['port'] === undefined ? 'A port of the server is already in use.' : `Port ${p['port']} is already in use.`),
  'port-denied': (p) => (p['port'] === undefined ? 'The server may not use its port.' : `The server may not use port ${p['port']}.`),
  'address-invalid': () => 'The address in "server-ip" does not belong to this computer.',
  'file-denied': (p) => `The server may not open "${p['file']}".`,
  'library-missing': (p) => `The system library "${p['file']}" is missing.`,
  'program-missing': () => 'A program file of the server is missing.',
  'java-missing': () => 'The Java that this server needs was not found.',
  'java-version': (p) => (p['needed'] === undefined ? `Java ${p['current']} does not fit this server.` : `The server needs Java ${p['needed']}, but runs with Java ${p['current']}.`),
  'java-options': (p) => `Java does not know the option "${p['option']}".`,
  eula: () => 'The Minecraft EULA is not accepted.',
  'mod-missing': (p) => `"${p['mod']}" needs "${p['other']}", which is not installed.`,
  'mod-version': (p) => `"${p['mod']}" needs another version of "${p['other']}".`,
  'mod-conflict': (p) => `"${p['mod']}" does not work together with "${p['other']}".`,
  'mod-duplicate': (p) => `The mod "${p['mod']}" is installed more than once.`,
  'mod-crashed': (p) => `The mod "${p['mod']}" failed.`,
  'world-newer': () => 'The world was saved with a newer version of Minecraft.',
  'world-incompatible': () => 'The world belongs to an incompatible version of Minecraft.',
  'world-damaged': () => 'The world data (level.dat) is damaged.',
  'datapack-broken': () => 'A data pack could not be loaded.',
  'tick-too-long': () => 'The server stopped responding.',
  killed: (p) => `Something outside ended the server (${p['signal']}).`,
  'program-crashed': (p) => `The server program itself crashed (${p['signal']}).`,
  'stopped-early': () => 'The server ended before it was ready.',
};

export function headlineOf(cause: DiagnosisCause): string {
  const text = HEADLINES[cause.code](cause.params);
  return cause.confidence === 'sure' ? text : `Probably: ${text}`;
}
