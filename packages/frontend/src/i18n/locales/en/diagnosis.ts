import type { DiagnosisCode, DiagnosisParams } from '@worldfoundry/backend/contract';

interface CauseText {
  headline: (p: DiagnosisParams) => string;
  // one sentence: why this ends a server, and what helps
  why: (p: DiagnosisParams) => string;
}

// What was wrong when a server crashed or could not be started
export const diagnosis = {
  title: 'What is wrong?',
  headlineLikely: (headline: string) => `Probably: ${headline}`,
  notRecognised: 'The reason was not recognised',
  notRecognisedWhy: 'The last lines in the console and the crash report, if there is one, show what the server said before it ended.',
  alternatives: 'It could also be',
  ownerOnly: 'Only the owner of WorldFoundry can change this.',
  technical: 'Technical details',
  details: 'Details',
  detailsOf: (server: string) => `Details of ${server}`,
  signal: (signal: string) => `Ended by ${signal}.`,
  // Minecraft: the installed version cannot be installed again in place
  programMissingMinecraft: 'Without it the server cannot start; put the file back into the server folder, or create a new server and move the world there.',
  causes: {
    'memory-heap': { headline: () => 'The server ran out of memory', why: () => 'It needed more memory than Java may use; give it more, or use fewer mods or a smaller view distance.' },
    'memory-limit': {
      headline: (p) => `The server needed more memory than its limit of ${p['mb']} MB`,
      why: () => 'The system ends a server that goes over its memory limit; raise the limit or let the server use less.',
    },
    'memory-system': {
      headline: () => 'The computer does not have enough free memory for this server',
      why: () => 'Java could not get the memory it was set to use; stop other programs or give this server less.',
    },
    'disk-full': { headline: () => 'The disk is full', why: () => 'The server could not write its files any more; delete something, for example old backups.' },
    'port-in-use': {
      headline: (p) => (p['port'] === undefined ? 'A port of the server is already in use' : `Port ${p['port']} is already in use`),
      why: () => 'Another server or program uses it, and only one can have it at a time.',
    },
    'port-denied': {
      headline: (p) => (p['port'] === undefined ? 'The server may not use its port' : `The server may not use port ${p['port']}`),
      why: () => 'The system does not allow it; ports from 1024 up usually work.',
    },
    'address-invalid': {
      headline: () => 'The address in "server-ip" does not belong to this computer',
      why: () => 'The server can only listen on an address of its own; leaving "server-ip" empty works everywhere.',
    },
    'file-denied': { headline: (p) => `The server may not open "${p['file']}"`, why: () => 'The file belongs to another user, or another program keeps it open.' },
    'library-missing': { headline: (p) => `The system library "${p['file']}" is missing`, why: () => 'The program of this game needs it; it has to be installed on the computer.' },
    'program-missing': { headline: () => 'A program file of the server is missing', why: () => 'Without it the server cannot start; installing the server files again brings it back.' },
    'java-missing': { headline: () => 'The Java that this server needs was not found', why: () => 'A Minecraft server is a Java program; install the right Java or choose another one.' },
    'java-version': {
      headline: (p) => (p['needed'] === undefined ? `Java ${p['current']} does not fit this server` : `The server needs Java ${p['needed']}, but runs with Java ${p['current']}`),
      why: () => 'Every version of Minecraft and of some mods needs a certain Java; choose one that fits.',
    },
    'java-options': { headline: (p) => `Java does not know the option "${p['option']}"`, why: () => 'Java does not start with an unknown option; remove it from the additional JVM arguments.' },
    eula: { headline: () => 'The Minecraft EULA is not accepted', why: () => 'Mojang lets a server start only after its license was accepted.' },
    'mod-missing': { headline: (p) => `"${p['mod']}" needs "${p['other']}", which is not installed`, why: () => 'Install the missing one, or remove or disable the mod that needs it.' },
    'mod-version': {
      headline: (p) => `"${p['mod']}" needs another version of "${p['other']}"`,
      why: (p) => `${p['needed'] === undefined ? '' : `It asks for ${p['needed']}. `}Version ${p['present']} is installed; update or replace one of the two.`,
    },
    'mod-conflict': { headline: (p) => `"${p['mod']}" does not work together with "${p['other']}"`, why: () => 'The server does not start with both; remove or disable one of them.' },
    'mod-duplicate': { headline: (p) => `The mod "${p['mod']}" is installed more than once`, why: (p) => `The server starts only with one of these files: ${p['files']}` },
    'mod-crashed': { headline: (p) => `The mod "${p['mod']}" failed`, why: () => 'An error in this mod ended the server; update it, or disable it to see whether the server runs without it.' },
    'world-newer': {
      headline: () => 'The world was saved with a newer version of Minecraft',
      why: () => 'An older version cannot read it; use the newer version again or restore a backup from before the change.',
    },
    'world-incompatible': { headline: () => 'The world belongs to an incompatible version of Minecraft', why: () => 'This version cannot open it; use the version the world was made with.' },
    'world-damaged': { headline: () => 'The world data is damaged', why: () => 'The server cannot read the main file of the world (level.dat); a backup brings it back.' },
    'datapack-broken': { headline: () => 'A data pack could not be loaded', why: () => 'The server does not start with a broken data pack; the console names it.' },
    'tick-too-long': {
      headline: () => 'The server stopped responding',
      why: (p) => `${p['seconds'] === undefined ? 'It' : `A single step of the game took ${p['seconds']} seconds, so it`} was ended by its own watchdog; the crash report shows what it was busy with.`,
    },
    killed: { headline: (p) => `Something outside ended the server (${p['signal']})`, why: () => 'It did not stop by itself; another program, a person or the system ended it.' },
    'program-crashed': { headline: (p) => `The server program itself crashed (${p['signal']})`, why: () => 'This is an error in the program or in one of its libraries, not in the settings.' },
    'stopped-early': { headline: () => 'The server ended before it was ready', why: () => 'It gave no reason that is known here; its last lines in the console may tell more.' },
  } satisfies Record<DiagnosisCode, CauseText> as Record<DiagnosisCode, CauseText>,
  actions: {
    memory: 'Change the memory',
    limits: 'Change the limits',
    java: 'Choose the Java',
    eula: 'Read and accept the EULA',
    port: 'Change the port',
    portFile: 'Change the port in the settings file',
    properties: 'Open the server properties',
    mods: (plural: string) => `Open the ${plural.toLowerCase()}`,
    storage: 'See what uses the disk',
    version: 'Open the version settings',
    update: 'Open the game update',
    backups: 'Open the backups',
    console: 'Open the console',
    report: 'Open the crash report',
  },
};
