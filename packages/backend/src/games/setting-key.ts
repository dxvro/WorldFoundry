import { AppError } from '../http/errors.js';

// Helpers for the settings files a user may edit and WorldFoundry writes its own values into. How a game reads such a
// file is often not documented, so a key counts as the same one in every form a reader could take it for.

// "  Port ", "PORT" and "\u0001port" become "port". Whitespace, control and invisible characters go; the way over upper
// case also folds the letters that only a case-insensitive comparison sees as equal (dotless i, long s, Kelvin sign).
export const foldKey = (key: string): string => key.toUpperCase().toLowerCase().replace(/[\s\p{C}\u0307]/gu, '');

export interface TextLine {
  text: string;
  // empty only for a last line without a line end
  eol: string;
}

// A lone \r ends a line as well, as it does for .NET, Java and Unreal. It becomes \n, so every reader sees the same lines.
export function splitLines(text: string): TextLine[] {
  const parts = text.split(/(\r\n|\r|\n)/);
  const lines: TextLine[] = [];
  for (let index = 0; index < parts.length; index += 2) lines.push({ text: parts[index] ?? '', eol: (parts[index + 1] ?? '').replace(/^\r$/, '\n') });
  if (lines.at(-1)?.text === '') lines.pop();
  return lines;
}

// the line end for new lines
export const newlineOf = (lines: TextLine[]): string => lines[0]?.eol || '\n';

// A file whose meaning is not clear is not written and the server not started: guessing could lose settings of the user
// or start the game without the values WorldFoundry sets.
export const unreadableConfig = (file: string, problem: string): AppError =>
  new AppError(422, 'CONFIG_FILE_INVALID', `${file} cannot be read: ${problem}. Please correct it in the settings files of the server.`);
