import type { GameDefinition } from '@worldfoundry/backend/contract';
import type { ServerView } from './types';

export const MB = 1024 * 1024;

export interface MemoryDenominator {
  mb: number;
  bytes: number;
  // 'heap': Java -Xmx setting (process RSS can exceed this); 'cgroup': hard process memory limit
  source: 'heap' | 'cgroup';
}

export function usesJavaHeap(definition: GameDefinition | undefined): boolean {
  return definition?.hasHeapLimit === true;
}

// Effective memory denominator: the smaller of the Java heap maximum (only for games that really use maxRamMb)
// and memoryLimitMb when set and cgroup limits are available on this host. Null when neither applies (including
// while the game list has not loaded yet and no cgroup limit is active).
export function serverMemoryLimit(
  server: Pick<ServerView, 'maxRamMb' | 'memoryLimitMb'>,
  definition: GameDefinition | undefined,
  limitsAvailable: boolean,
): MemoryDenominator | null {
  const heapMb = usesJavaHeap(definition) ? server.maxRamMb : null;
  const cgroupMb = limitsAvailable && server.memoryLimitMb !== null ? server.memoryLimitMb : null;
  if (cgroupMb !== null && (heapMb === null || cgroupMb <= heapMb)) {
    return { mb: cgroupMb, bytes: cgroupMb * MB, source: 'cgroup' };
  }
  if (heapMb === null) return null;
  return { mb: heapMb, bytes: heapMb * MB, source: 'heap' };
}

// Effective CPU limit (100 = one core), only when cgroup limits are available on this host.
export function serverCpuLimit(server: Pick<ServerView, 'cpuLimitPercent'>, limitsAvailable: boolean): number | null {
  return limitsAvailable ? server.cpuLimitPercent : null;
}
