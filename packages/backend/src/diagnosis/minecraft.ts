import { action, cause, lineRule, type Rule } from './rule.js';
import { safeFileName, safeName } from './text.js';
import type { DiagnosisCause, DiagnosisParams } from './types.js';

// Java 8 has class file version 52, and every later one counts up by one
const CLASS_FILE_OFFSET = 44;
const CLASS_VERSION =
  /^[\w.$ :"]{0,200}java\.lang\.UnsupportedClassVersionError: ([\w/$.-]{1,200}) has been compiled by a more recent version of the Java Runtime \(class file version (\d{1,3})\.\d{1,5}\), this version of the Java Runtime only recognizes class file versions up to (\d{1,3})\.\d{1,5}$/;
const MAIN_CLASS_FAILED = /^Error: LinkageError occurred while loading main class /;

const BIND_FAILED = '**** FAILED TO BIND TO PORT!';
const LINES_AFTER_BIND = 4;

const START_FAILED = 'Failed to start the minecraft server';

const FABRIC_HEADER = /^(?:net\.fabricmc\.loader\.impl\.FormattedException: )?Some of your mods are incompatible with the game or each other!$/;
const FABRIC_MOD = /^(?:- )?Mod '(.{1,100}?)' \(([\w-]{1,64})\) \S{1,80} (requires|is incompatible with) (.{1,160}?) of (?:mod )?(?:'(.{1,100}?)' \(([\w-]{1,64})\)|([\w-]{1,64})), (.{1,200})!$/;
const FABRIC_MISSING = 'which is missing';
const FABRIC_WRONG = /^but only the wrong versions? (?:is|are) present: ([\w.+-]{1,60})(?:, .{1,160})?$/;
const FABRIC_CONFLICT = /^yet (?:a )?conflicting versions? (?:is|are) present: /;
const FABRIC_VERSION = /^version ([\w.+-]{1,60})( or later)?$/;

const FORGE_MISSING_HEADER = 'Missing or unsupported mandatory dependencies:';
const FORGE_MISSING = /^Mod ID: '([^']{1,64})', Requested by: '([^']{1,64})', Expected range: '([^']{0,120})', Actual version: '([^']{1,80})'$/;
const FORGE_DUPLICATE_HEADER = 'Found duplicate mods:';
const FORGE_DUPLICATE = /^Mod ID: '([^']{1,64})' from mod files: (.{1,400})$/;
const FORGE_ERRORS_HEADER = /^(?:net\.neoforged\.fml\.ModLoadingException|net\.minecraftforge\.fml\.LoadingFailedException): Loading errors encountered:(?: \[)?$/;
const FORGE_ERROR = /^(?:- )?(.{1,100}?) \(([\w.-]{1,64})\) (?:has failed to load correctly|has class loading errors|encountered an error (?:during|while dispatching) the [\w.$ ]{1,120} event(?: phase)?)$/;
const LINES_AFTER_HEADER = 40;

const SUSPECTED = /^Suspected Mods?:$/;
const SUSPECT = /^(.{1,100}?) \(([\w.-]{1,64})\), Version: /;

const lastIndex = (lines: readonly string[], test: (line: string) => boolean): number => lines.findLastIndex(test);

const plainVersion = (raw: string): string | null => (/^[\w.+-]{1,60}$/.test(raw) ? raw : null);

function fabricCause(line: string): DiagnosisCause | null {
  const match = FABRIC_MOD.exec(line);
  if (match === null) return null;
  const [, name = '', id = '', relation, range = '', otherName, namedId, bareId] = match;
  const rest = match[8] ?? '';
  const otherId = namedId ?? bareId ?? '';
  const mod = safeName(name, id);
  const other = safeName(otherName ?? otherId, otherId);
  if (relation === 'is incompatible with') return FABRIC_CONFLICT.test(rest) ? cause('mod-conflict', action('open-mods', id), { mod, other }) : null;
  const wanted = FABRIC_VERSION.exec(range);
  if (rest === FABRIC_MISSING) return cause('mod-missing', action('open-mods', id), { mod, other });
  const present = FABRIC_WRONG.exec(rest)?.[1];
  if (present === undefined) return null;
  if (otherId === 'java') {
    // "version 8 or earlier" asks for an older Java: without a plain "or later" only the installed one is named
    const needed = wanted?.[2] === undefined ? null : wanted[1];
    return cause('java-version', action('open-java'), { current: present, ...(needed == null ? {} : { needed }) });
  }
  return cause('mod-version', action('open-mods', id), { mod, other, present, ...(wanted === null ? {} : { needed: wanted[1] as string }) });
}

function forgeDependency(line: string): DiagnosisCause | null {
  const match = FORGE_MISSING.exec(line);
  if (match === null) return null;
  const [, otherId = '', id = '', range = '', actual = ''] = match;
  const mod = safeName(id);
  const other = safeName(otherId);
  if (actual === '[MISSING]') return cause('mod-missing', action('open-mods', mod), { mod, other });
  // the lower end of a Maven range such as [47.1.3,)
  const needed = plainVersion(/^\[([^,\])]{1,60})/.exec(range)?.[1] ?? '');
  const present = plainVersion(actual);
  if (present === null) return null;
  return cause('mod-version', action('open-mods', mod), { mod, other, present, ...(needed === null ? {} : { needed }) });
}

function forgeDuplicate(line: string): DiagnosisCause | null {
  const match = FORGE_DUPLICATE.exec(line);
  if (match === null) return null;
  const mod = safeName(match[1] as string);
  const files = (match[2] as string).split(', ').slice(0, 3).map(safeFileName).join(', ');
  return cause('mod-duplicate', action('open-mods', mod), { mod, files });
}

function forgeError(line: string): DiagnosisCause | null {
  const match = FORGE_ERROR.exec(line);
  if (match === null) return null;
  const id = match[2] as string;
  return cause('mod-crashed', action('open-mods', id), { mod: safeName(match[1] as string, id) });
}

// Everything `read` recognises in the lines after the last header
function listRule(isHeader: (line: string) => boolean, read: (line: string) => DiagnosisCause | null): Rule {
  return {
    phase: 'start',
    find: ({ lines }) => {
      const header = lastIndex(lines, isHeader);
      if (header === -1) return [];
      return lines
        .slice(header + 1, header + 1 + LINES_AFTER_HEADER)
        .map(read)
        .filter((entry) => entry !== null);
    },
  };
}

export const MINECRAFT_RULES: readonly Rule[] = [
  lineRule(/^You need to agree to the EULA in order to run the server\. Go to eula\.txt for more info\.$/, () => cause('eula', action('accept-eula')), 'start'),
  {
    phase: 'start',
    find: ({ lines, port }) => {
      const failed = lastIndex(lines, (line) => line === BIND_FAILED);
      const reason = failed === -1 ? undefined : lines.slice(failed + 1, failed + 1 + LINES_AFTER_BIND).find((line) => line.startsWith('The exception was: '));
      if (reason === undefined) return [];
      const params: DiagnosisParams = port === null ? {} : { port };
      // the server prints "Perhaps a server is already running on that port?" for all of these
      if (/: Address already in use(?::|$)/.test(reason)) return [cause('port-in-use', action('change-port'), params)];
      if (/: Permission denied$/.test(reason)) return [cause('port-denied', action('change-port'), params)];
      if (/: Cannot assign requested address(?::|$)/.test(reason)) return [cause('address-invalid', action('open-properties'))];
      return [];
    },
  },
  {
    phase: 'start',
    find: ({ lines }) => {
      // the same error of a plugin does not end the server: only the program itself counts
      const index = lastIndex(lines, (line) => CLASS_VERSION.test(line));
      const line = lines[index];
      const match = line === undefined ? null : CLASS_VERSION.exec(line);
      if (line === undefined || match === null) return [];
      const ofServer = line.startsWith('Exception in thread "main" ') || (match[1] as string).startsWith('net/minecraft/') || MAIN_CLASS_FAILED.test(lines[index - 1] ?? '');
      if (!ofServer) return [];
      return [cause('java-version', action('open-java'), { needed: Number(match[2]) - CLASS_FILE_OFFSET, current: Number(match[3]) - CLASS_FILE_OFFSET })];
    },
  },
  {
    phase: 'start',
    find: ({ lines }) => {
      const failed = lastIndex(lines, (line) => line === START_FAILED);
      const match = failed === -1 ? null : /^java\.nio\.file\.AccessDeniedException: (.{1,400})$/.exec(lines[failed + 1] ?? '');
      return match === null ? [] : [cause('file-denied', action('open-console'), { file: safeFileName(match[1] as string) })];
    },
  },
  listRule((line) => FABRIC_HEADER.test(line), fabricCause),
  listRule((line) => line === FORGE_MISSING_HEADER, forgeDependency),
  listRule((line) => line === FORGE_DUPLICATE_HEADER, forgeDuplicate),
  listRule((line) => FORGE_ERRORS_HEADER.test(line), forgeError),
  lineRule(
    /^(?:Exception in thread "main" |Caused by: )?java\.lang\.RuntimeException: Could not execute entrypoint stage '[\w:.-]{1,80}' due to errors, provided by '([\w-]{1,64})'(?: at '[^']{1,200}')?!$/,
    (match) => cause('mod-crashed', action('open-mods', match[1]), { mod: match[1] as string }),
    'start',
  ),
  lineRule(/^(?:java\.lang\.RuntimeException: )?Server attempted to load chunk saved with newer version of minecraft! \d{1,6} > \d{1,6}$/, () => cause('world-newer', action('change-version'))),
  lineRule(/^This world was created by an incompatible version\.$/, () => cause('world-incompatible', action('change-version')), 'start'),
  lineRule(/^Failed to load world data(?: from .{1,250} and .{1,250})?\. World files may be corrupted\. Shutting down\.$/, () => cause('world-damaged', action('restore-backup')), 'start'),
  lineRule(/^Failed to load datapacks, can't proceed with server load\./, () => cause('datapack-broken', action('open-console')), 'start'),
  {
    find: ({ lines }) => {
      const end = lastIndex(lines, (line) => line === 'Considering it to be crashed, server will forcibly shutdown.');
      const match = end === -1 ? null : /^A single server tick took (\d{1,8})(?:[.,]\d{1,4})? seconds \(should be max /.exec(lines[end - 1] ?? '');
      return match === null ? [] : [cause('tick-too-long', action('open-crash-report'), { seconds: Number(match[1]) })];
    },
  },
  lineRule(/^The server has stopped responding! This is \(probably\) not a Paper bug\.$/, () => cause('tick-too-long', action('open-crash-report'))),
  {
    // Forge names the mods whose code is in the stack trace; with several of them it is not clear which one it was
    find: ({ report }) => {
      const header = report.findIndex((line) => SUSPECTED.test(line));
      if (header === -1) return [];
      const end = report.findIndex((line, index) => index > header && (line === 'Stacktrace:' || line.startsWith('-- ')));
      const suspects = report.slice(header + 1, end === -1 ? undefined : end).flatMap((line) => {
        const match = SUSPECT.exec(line);
        return match === null ? [] : [match];
      });
      const [only] = suspects;
      if (only === undefined || suspects.length > 1) return [];
      const id = only[2] as string;
      return [cause('mod-crashed', action('open-mods', id), { mod: safeName(only[1] as string, id) }, 'likely')];
    },
  },
];
