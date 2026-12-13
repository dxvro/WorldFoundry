import type { GameDefinition } from '@worldfoundry/backend/contract';
import { describe, expect, it } from 'vitest';
import { MB, serverCpuLimit, serverMemoryLimit, usesJavaHeap } from './limits';

const gameDef = (id: GameDefinition['id'], hasHeapLimit: boolean): GameDefinition => ({
  id,
  name: id,
  availability: 'available',
  tested: true,
  features: [],
  rightsHolders: [],
  disclaimer: '',
  eula: null,
  delivery: { kind: 'vendor-download' },
  platforms: ['linux'],
  ports: [],
  modSources: [],
  summary: '',
  diskGb: 1,
  ramGb: 4,
  hasHeapLimit,
});

describe('resource limit helpers', () => {
  it('derives Java heap usage solely from the loaded game definition', () => {
    expect(usesJavaHeap(gameDef('minecraft', true))).toBe(true);
    expect(usesJavaHeap(gameDef('valheim', false))).toBe(false);
    expect(usesJavaHeap(undefined)).toBe(false);
  });

  it('picks the smaller of Java heap and active cgroup limit, or null when neither applies', () => {
    const mcDef = gameDef('minecraft', true);
    const valheimDef = gameDef('valheim', false);

    // Java server without cgroup limit: heap
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: null }, mcDef, true)).toEqual({
      mb: 4096,
      bytes: 4096 * MB,
      source: 'heap',
    });
    // Java server with larger cgroup limit: smaller value is heap
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 6144 }, mcDef, true)).toEqual({
      mb: 4096,
      bytes: 4096 * MB,
      source: 'heap',
    });
    // Java server with smaller cgroup limit: cgroup wins when limits are available
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 3072 }, mcDef, true)).toEqual({
      mb: 3072,
      bytes: 3072 * MB,
      source: 'cgroup',
    });
    // Java server with equal cgroup limit: hard cgroup limit
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 4096 }, mcDef, true)).toEqual({
      mb: 4096,
      bytes: 4096 * MB,
      source: 'cgroup',
    });
    // Java server when cgroup limits are unavailable on this host: ignores memoryLimitMb
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 2048 }, mcDef, false)).toEqual({
      mb: 4096,
      bytes: 4096 * MB,
      source: 'heap',
    });

    // While the game list has not loaded: no heap fallback, cgroup still applies when active
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: null }, undefined, true)).toBeNull();
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 3072 }, undefined, true)).toEqual({
      mb: 3072,
      bytes: 3072 * MB,
      source: 'cgroup',
    });

    // Non-Java server without cgroup limit: ignores maxRamMb
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: null }, valheimDef, true)).toBeNull();
    // Non-Java server with cgroup limit when available
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 6144 }, valheimDef, true)).toEqual({
      mb: 6144,
      bytes: 6144 * MB,
      source: 'cgroup',
    });
    // Non-Java server with cgroup limit when unavailable on host
    expect(serverMemoryLimit({ maxRamMb: 4096, memoryLimitMb: 6144 }, valheimDef, false)).toBeNull();
  });

  it('returns the CPU limit only when set and limits are available', () => {
    expect(serverCpuLimit({ cpuLimitPercent: 200 }, true)).toBe(200);
    expect(serverCpuLimit({ cpuLimitPercent: 200 }, false)).toBeNull();
    expect(serverCpuLimit({ cpuLimitPercent: null }, true)).toBeNull();
  });
});
