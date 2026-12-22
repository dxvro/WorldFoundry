// What went wrong when a server crashed or could not be started. Only codes and parameters: the interface words them.
// This file must stay free of Node imports: the frontend imports its types through contract.ts.

export const DIAGNOSIS_CODES = [
  // memory and disk
  'memory-heap',
  'memory-limit',
  'memory-system',
  'disk-full',
  // network
  'port-in-use',
  'port-denied',
  'address-invalid',
  // program, files and Java
  'file-denied',
  'library-missing',
  'program-missing',
  'java-missing',
  'java-version',
  'java-options',
  // Minecraft
  'eula',
  'mod-missing',
  'mod-version',
  'mod-conflict',
  'mod-duplicate',
  'mod-crashed',
  'world-newer',
  'world-incompatible',
  'world-damaged',
  'datapack-broken',
  'tick-too-long',
  // only how the process ended
  'killed',
  'program-crashed',
  'stopped-early',
] as const;
export type DiagnosisCode = (typeof DIAGNOSIS_CODES)[number];

// Where the solution is. Each one leads to a place in the interface; none changes anything by itself.
export const DIAGNOSIS_ACTIONS = [
  'open-memory',
  'open-limits',
  'open-java',
  'accept-eula',
  'change-port',
  'open-properties',
  // target: the id of a mod
  'open-mods',
  'open-storage',
  'change-version',
  'repair-program',
  'restore-backup',
  'open-console',
  'open-crash-report',
] as const;
export type DiagnosisActionCode = (typeof DIAGNOSIS_ACTIONS)[number];

export interface DiagnosisAction {
  code: DiagnosisActionCode;
  target: string | null;
}

export type DiagnosisParams = Record<string, string | number>;

export interface DiagnosisCause {
  code: DiagnosisCode;
  // names from a log (mods, files) are untrusted text: shortened and without control characters, paths or addresses
  params: DiagnosisParams;
  confidence: 'sure' | 'likely';
  action: DiagnosisAction;
}

export interface Diagnosis {
  // when the process ended, and when it was started (null: no process was created)
  at: number;
  startedAt: number | null;
  exitCode: number | null;
  signal: string | null;
  // whether the server had already been online
  phase: 'start' | 'running';
  // best first; empty: not recognised
  causes: DiagnosisCause[];
}
