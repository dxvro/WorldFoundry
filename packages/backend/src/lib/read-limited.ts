import { open, type FileHandle } from 'node:fs/promises';

const CHUNK = 64 * 1024;

// Reads a file whole, but only up to a limit: a few megabytes of archive can unpack to gigabytes
export async function readLimited(file: string, maxBytes: number, tooLarge: () => Error): Promise<Buffer> {
  const handle = await open(file, 'r');
  try {
    return await readHandleLimited(handle, maxBytes, tooLarge);
  } finally {
    await handle.close();
  }
}

// The same for an open file, from its start; the caller closes it. The size is only a first check, because the file can
// grow while it is read: never more than one byte above the limit is taken in.
export async function readHandleLimited(handle: FileHandle, maxBytes: number, tooLarge: () => Error): Promise<Buffer> {
  const { size } = await handle.stat();
  if (size > maxBytes) throw tooLarge();
  const chunks: Buffer[] = [];
  let total = 0;
  // one byte more than expected, so a file of the stated size needs a single buffer
  let chunk = Buffer.alloc(size + 1);
  let filled = 0;
  for (;;) {
    const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, total);
    if (bytesRead === 0) break;
    filled += bytesRead;
    total += bytesRead;
    if (total > maxBytes) throw tooLarge();
    if (filled < chunk.length) continue;
    chunks.push(chunk);
    chunk = Buffer.alloc(Math.min(CHUNK, maxBytes + 1 - total));
    filled = 0;
  }
  const rest = chunk.subarray(0, filled);
  return chunks.length === 0 ? rest : Buffer.concat([...chunks, rest]);
}
