import { setTimeout as sleep } from 'node:timers/promises';
import { AppError } from '../http/errors.js';
import { fetchAllowed } from '../mods/downloader.js';

// The "Required items" of a Workshop item. Steam tells them only on the page of the item (GetPublishedFileDetails does
// not have them without a key). The site answers 429 after a few fast requests, so there is a pause between two, and a
// refused one is tried again twice.
const HOST = 'steamcommunity.com';
const SPACING_MS = 1500;
const RETRY_MS = [5000, 15_000] as const;
const TIMEOUT_MS = 20_000;
const MAX_PAGE_BYTES = 8 * 1024 * 1024;

export interface WorkshopPagesApi {
  requiredItems(id: string, signal: AbortSignal): Promise<string[]>;
}

const CONTAINER = /<div\b[^>]*\bid="RequiredItems"[^>]*>/;
// one link after the other, and nothing else between them
const ENTRY = /\s*<a href="https:\/\/steamcommunity\.com\/(?:workshop|sharedfiles)\/filedetails\/\?id=(\d{1,20})"[^>]*>[^]*?<\/a>/y;

export function parseRequiredItems(html: string): string[] {
  const start = CONTAINER.exec(html);
  if (start === null) return [];
  const ids = new Set<string>();
  ENTRY.lastIndex = start.index + start[0].length;
  for (let match = ENTRY.exec(html); match !== null; match = ENTRY.exec(html)) ids.add(match[1] as string);
  return [...ids];
}

async function readPage(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body ?? []) {
    total += chunk.byteLength;
    if (total > MAX_PAGE_BYTES) throw new AppError(502, 'UPSTREAM_INVALID', `The response from "${HOST}" has an unexpected format.`, undefined, { host: HOST });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class SteamWorkshopPages implements WorkshopPagesApi {
  // the end of the pause after the last request; every request goes through this chain
  private free: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly fetchFn: typeof fetch = fetch,
    private readonly wait: (ms: number, signal?: AbortSignal) => Promise<unknown> = (ms, signal) => sleep(ms, undefined, { ref: false, ...(signal === undefined ? {} : { signal }) }),
  ) {}

  async requiredItems(id: string, signal: AbortSignal): Promise<string[]> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        return parseRequiredItems(await this.page(id, signal));
      } catch (error) {
        const pause = RETRY_MS[attempt];
        if (pause === undefined || signal.aborted) throw error;
        await this.wait(pause, signal);
      }
    }
  }

  private async page(id: string, signal: AbortSignal): Promise<string> {
    const turn = this.free;
    let done = (): void => undefined;
    this.free = new Promise<void>((resolve) => (done = resolve)).then(() => this.wait(SPACING_MS));
    await turn;
    try {
      const response = await fetchAllowed(`https://${HOST}/sharedfiles/filedetails/?id=${id}`, [HOST], { fetch: this.fetchFn, timeoutMs: TIMEOUT_MS, signal }, { 'Accept-Language': 'en' }).catch((error: unknown) => {
        if (error instanceof AppError && error.code === 'DOWNLOAD_URL_REJECTED') throw error;
        throw new AppError(502, 'UPSTREAM_UNREACHABLE', `The service "${HOST}" is not reachable.`, undefined, { host: HOST });
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new AppError(502, 'UPSTREAM_ERROR', `The service "${HOST}" responded with HTTP ${response.status}.`, undefined, { host: HOST, status: response.status });
      }
      return await readPage(response);
    } finally {
      done();
    }
  }
}
