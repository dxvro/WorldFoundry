import path from 'node:path';
import { readServerText } from '../lib/server-files.js';
import { prepareLines } from './text.js';

const REPORT_SAVED = /^This crash report has been saved to: .{0,450}[\\/]crash-reports[\\/](crash-[\w.-]{1,100}\.txt)$/;
const MAX_REPORT_BYTES = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 2000;

// The name of the crash report that Minecraft says it wrote; null without one
export function crashReportName(lines: readonly string[]): string | null {
  return prepareLines(lines).findLast((line) => REPORT_SAVED.test(line))?.replace(REPORT_SAVED, '$1') ?? null;
}

// An extra: a report that is missing, too large, slow to read or a link out of the server folder is left out
export async function readCrashReport(serverDir: string, name: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => resolve(''), READ_TIMEOUT_MS);
  });
  const text = readServerText(serverDir, path.join(serverDir, 'crash-reports', name), { maxBytes: MAX_REPORT_BYTES }).catch(() => '');
  try {
    return (await Promise.race([text, late])).split('\n');
  } finally {
    clearTimeout(timer);
  }
}
