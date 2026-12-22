import { WORLD_COMPRESSION_ESTIMATE } from '../lib/disk.js';

export const MIB = 1024 * 1024;

// free space an archive of `rawBytes` is expected to need, with some headroom
export const archiveSpace = (rawBytes: number): number => Math.ceil(rawBytes * WORLD_COMPRESSION_ESTIMATE) + 64 * MIB;
