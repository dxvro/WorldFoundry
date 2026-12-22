import type { GameId } from '../games/types.js';
import type { MessageParamValue, MessageRef } from '../messages.js';
import { GAME_RULES, GENERAL_RULES } from './rules.js';
import { action, cause } from './rule.js';
import { prepareLines } from './text.js';
import type { DiagnosisCause } from './types.js';

export interface DiagnosisInput {
  game: GameId;
  exitCode: number | null;
  signal: string | null;
  memoryLimitMb: number | null;
  phase: 'start' | 'running';
  port: number | null;
  // the last lines the server itself printed (not those of WorldFoundry, not typed commands)
  lines: readonly string[];
  // the lines of the crash report of this run
  report?: readonly string[];
}

const MAX_CAUSES = 3;

// A program that runs inside another one (sandbox, start script) reports a signal as 128 + its number
const SIGNAL_BY_CODE: Readonly<Record<number, string>> = { 132: 'SIGILL', 134: 'SIGABRT', 135: 'SIGBUS', 137: 'SIGKILL', 139: 'SIGSEGV', 143: 'SIGTERM' };
const FAULTS: ReadonlySet<string> = new Set(['SIGILL', 'SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGSEGV', 'SIGSYS', 'SIGTRAP']);

function byExit(input: DiagnosisInput, known: boolean): DiagnosisCause[] {
  const signal = input.signal ?? (input.exitCode === null ? undefined : SIGNAL_BY_CODE[input.exitCode]) ?? null;
  // the kernel kills a server that needs more than its limit
  if (signal === 'SIGKILL' && input.memoryLimitMb !== null) return [cause('memory-limit', action('open-limits'), { mb: input.memoryLimitMb }, 'likely')];
  if (known) return [];
  if (signal !== null) return [cause(FAULTS.has(signal) ? 'program-crashed' : 'killed', action('open-console'), { signal }, input.signal === null ? 'likely' : 'sure')];
  return input.phase === 'start' ? [cause('stopped-early', action('open-console'), {}, 'likely')] : [];
}

const best = (causes: readonly DiagnosisCause[]): DiagnosisCause[] => {
  const seen = new Set<string>();
  const unique = causes.filter((entry) => {
    const key = JSON.stringify([entry.code, entry.params]);
    return seen.has(key) ? false : seen.add(key);
  });
  return [...unique.filter((entry) => entry.confidence === 'sure'), ...unique.filter((entry) => entry.confidence === 'likely')].slice(0, MAX_CAUSES);
};

// Why a server ended without being told to, best cause first; an empty list means "not recognised"
export function diagnoseExit(input: DiagnosisInput): DiagnosisCause[] {
  const lines = prepareLines(input.lines);
  const report = prepareLines(input.report ?? [], 'start');
  const found = [...(GAME_RULES[input.game] ?? []), ...GENERAL_RULES]
    .filter((rule) => rule.phase === undefined || rule.phase === input.phase)
    .flatMap((rule) => rule.find({ lines, report, phase: input.phase, port: input.port }));
  return best([...found, ...byExit(input, found.length > 0)]);
}

// ---- failed before there was a process ----

function refsIn(ref: MessageRef, depth = 0): MessageRef[] {
  const nested = Object.values(ref.params ?? {}).filter((value): value is MessageRef => typeof value === 'object');
  return depth > 3 ? [ref] : [ref, ...nested.flatMap((value) => refsIn(value, depth + 1))];
}

const numberOf = (value: MessageParamValue | undefined): number | null => (typeof value === 'number' ? value : null);

// The reason of a refused start is known: WorldFoundry named it itself (the code of the error, possibly inside another message)
export function diagnoseStartFailure(ref: MessageRef | null, game: GameId | null): DiagnosisCause[] {
  if (ref === null) return [];
  for (const { key, params } of refsIn(ref)) {
    switch (key) {
      case 'EULA_NOT_ACCEPTED':
        return [cause('eula', action('accept-eula'))];
      case 'PORT_IN_USE': {
        // the message can name another server; the diagnosis does not
        const port = numberOf(params?.['port']);
        return [cause(params?.['reason'] === 'denied' ? 'port-denied' : 'port-in-use', action('change-port'), port === null ? {} : { port })];
      }
      case 'DISK_FULL':
        return [cause('disk-full', action('open-storage'))];
      case 'SERVER_FILES_MISSING':
        return [cause('program-missing', action('repair-program'))];
      case 'JAVA_NOT_FOUND':
      case 'JAVA_VERSION_INCOMPATIBLE':
        return [cause('java-missing', action('open-java'))];
      case 'START_FAILED':
        // the program of this game is Java or the start file of the game
        if (params?.['reason'] !== 'java-not-found') break;
        return [game === 'minecraft' ? cause('java-missing', action('open-java')) : cause('program-missing', action('repair-program'))];
      default:
        break;
    }
  }
  return [];
}
