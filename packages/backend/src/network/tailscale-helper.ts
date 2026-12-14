import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { requestDirOf } from '../update/protocol.js';

// The way to the privileged helper (installer/linux/tailscale-setup.mjs, root): it installs Tailscale, connects this
// machine and switches the public link, so WorldFoundry itself needs no rights over Tailscale. The request file is
// written last and atomically; the answer can only be written by the helper.

const REQUEST_FILE = 'tailscale.json';
const STATUS_FILE = 'tailscale-status.json';
const HELPER = path.join('tools', 'tailscale-setup.mjs');
const POLL_MS = 300;
// systemd starts the helper at once; without an answer by then its trigger is not running
const PICKUP_MS = 20_000;

export type HelperRequest = { action: 'setup' } | { action: 'funnel-on'; httpsPort: number; targetPort: number } | { action: 'funnel-off'; httpsPort: number };
export type HelperStep = 'start' | 'install' | 'connect';

const base = { schema: z.literal(1), id: z.string() };
const StatusSchema = z.discriminatedUnion('state', [
  z.object({ ...base, state: z.literal('running'), step: z.enum(['start', 'install', 'connect']) }),
  z.object({ ...base, state: z.literal('done'), code: z.number().int().nullable(), stdout: z.string(), stderr: z.string() }),
  z.object({ ...base, state: z.literal('failed'), error: z.string(), message: z.string() }),
]);

export interface HelperOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

// code: DOWNLOAD, INSTALL, START, CONNECT (the step that failed), SILENT (no answer), TIMEOUT or INTERNAL
export class HelperError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface TailscaleHelper {
  run(request: HelperRequest, options: { timeoutMs: number; onStep?: (step: HelperStep) => void }): Promise<HelperOutput>;
}

// Present only where install.sh set it up (Linux with systemd); null: Tailscale is set up by hand
export function findTailscaleHelper(updateDir: string | undefined, installRoot: string, platform: NodeJS.Platform = process.platform): TailscaleHelper | null {
  if (platform !== 'linux' || updateDir === undefined) return null;
  return existsSync(requestDirOf(updateDir)) && existsSync(path.join(installRoot, HELPER)) ? fileHelper(updateDir) : null;
}

export function fileHelper(updateDir: string, timings: { pollMs?: number; pickupMs?: number } = {}): TailscaleHelper {
  const requestFile = path.join(requestDirOf(updateDir), REQUEST_FILE);
  const readStatus = async (id: string): Promise<z.infer<typeof StatusSchema> | null> => {
    try {
      const parsed = StatusSchema.safeParse(JSON.parse(await readFile(path.join(updateDir, STATUS_FILE), 'utf8')));
      return parsed.success && parsed.data.id === id ? parsed.data : null;
    } catch {
      return null;
    }
  };
  return {
    run: async (request, { timeoutMs, onStep }) => {
      const id = randomUUID();
      const temp = `${requestFile}.${id}.tmp`;
      try {
        await writeFile(temp, `${JSON.stringify({ schema: 1, id, ...request })}\n`, { mode: 0o640 });
        await rename(temp, requestFile);
      } catch (error) {
        await rm(temp, { force: true }).catch(() => undefined);
        throw new HelperError('INTERNAL', error instanceof Error ? error.message : String(error));
      }
      const started = Date.now();
      let step: HelperStep | null = null;
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, timings.pollMs ?? POLL_MS));
        const status = await readStatus(id);
        if (status?.state === 'done') return { code: status.code, stdout: status.stdout, stderr: status.stderr };
        if (status?.state === 'failed') throw new HelperError(status.error, status.message);
        if (status !== null && status.step !== step) {
          step = status.step;
          onStep?.(step);
        }
        const waited = Date.now() - started;
        if (status === null && waited > (timings.pickupMs ?? PICKUP_MS)) {
          // taken back, so that it is not carried out at some later time
          await rm(requestFile, { force: true }).catch(() => undefined);
          throw new HelperError('SILENT', 'The helper service worldfoundry-tailscale does not answer.');
        }
        if (waited > timeoutMs) throw new HelperError('TIMEOUT', 'The helper service worldfoundry-tailscale took too long.');
      }
    },
  };
}
