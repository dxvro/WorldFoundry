import type { GameId } from '../games/types.js';
import { MINECRAFT_RULES } from './minecraft.js';
import { action, cause, lineRule, type Rule } from './rule.js';

// Every rule stands on a line that the program prints for exactly this reason (the source is named at its test).
// Without such a line there is no rule: a wrong diagnosis is worse than none.

// ---- every game ----

export const GENERAL_RULES: readonly Rule[] = [
  lineRule(
    /^(?:Exception in thread "[^"]{1,80}" |Caused by: )?[\w.$]{1,160}(?:Exception|Error): (?:[^<>]{0,300}: )?(?:No space left on device|There is not enough space on the disk)$/,
    () => cause('disk-full', action('open-storage')),
  ),
  // the loader of Linux, before the program itself runs
  lineRule(
    /^[^<>:]{1,400}: error while loading shared libraries: ([\w.+-]{1,60}): cannot open shared object file: No such file or directory$/,
    (match) => cause('library-missing', action('open-console'), { file: match[1] as string }),
    'start',
  ),
];

// ---- games that run in Java ----

export const JAVA_RULES: readonly Rule[] = [
  lineRule(/^(?:Exception in thread "[^"]{1,80}" |Caused by: |[\w.$]{1,160}Exception: )?java\.lang\.OutOfMemoryError: (?:Java heap space|GC overhead limit exceeded)$/, () =>
    cause('memory-heap', action('open-memory')),
  ),
  lineRule(/^Could not reserve enough space for \d{1,15} ?KB object heap$/, () => cause('memory-system', action('open-memory')), 'start'),
  lineRule(/^# There is insufficient memory for the Java Runtime Environment to continue\.$/, () => cause('memory-system', action('open-memory'), {}, 'likely')),
  lineRule(/^Unrecognized VM option '([\w+:=.-]{1,60})'$/, (match) => cause('java-options', action('open-java'), { option: match[1] as string }), 'start'),
  lineRule(/^Error: Unable to access jarfile \S.{0,300}$/, () => cause('program-missing', action('repair-program')), 'start'),
];

// ---- per game ----

// 5 is SOCKET_PORT_ALREADY_IN_USE of the network library RakNet
const ZOMBOID_RULES: readonly Rule[] = [
  lineRule(/^(?:[A-Z]{3,5} *: [^<>]{1,120}> [\d,]{1,20}> )?RakNet\.Startup\(\) return code: 5 \(0 means success\)$/, (_match, input) => cause('port-in-use', action('change-port'), input.port === null ? {} : { port: input.port }), 'start'),
];

export const GAME_RULES: Partial<Record<GameId, readonly Rule[]>> = {
  minecraft: [...MINECRAFT_RULES, ...JAVA_RULES],
  zomboid: [...ZOMBOID_RULES, ...JAVA_RULES],
};
