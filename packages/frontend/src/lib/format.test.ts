import { afterEach, describe, expect, it, vi } from 'vitest';

describe('format date/time caching', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('reuses Intl.DateTimeFormat instances per locale and kind', async () => {
    vi.resetModules();
    const RealDateTimeFormat = Intl.DateTimeFormat;
    let created = 0;
    const SpyDateTimeFormat = new Proxy(RealDateTimeFormat, {
      construct(target, args, newTarget) {
        created += 1;
        return Reflect.construct(target, args, newTarget);
      },
    });
    vi.stubGlobal(
      'Intl',
      new Proxy(Intl, {
        get(target, prop, receiver) {
          return prop === 'DateTimeFormat' ? SpyDateTimeFormat : Reflect.get(target, prop, receiver);
        },
      }),
    );

    const { formatClock, formatDateTime, formatDayTime } = await import('./format');
    const t0 = Date.UTC(2026, 0, 15, 14, 5, 9);
    const firstClock = formatClock(t0);
    const firstDateTime = formatDateTime(t0);
    const firstDayTime = formatDayTime(t0);
    expect(created).toBe(3);

    for (let i = 1; i <= 20; i += 1) {
      expect(formatClock(t0 + i * 1000)).not.toBe('');
      expect(formatDateTime(t0 + i * 1000)).not.toBe('');
      expect(formatDayTime(t0 + i * 60_000)).not.toBe('');
    }
    expect(firstClock).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(firstDateTime).not.toBe('–');
    expect(firstDayTime).not.toBe('–');
    expect(created).toBe(3);
  });
});
