import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isAbort } from './api';
import { parseRoute } from './router';
import {
  allAcknowledged,
  buildSelection,
  hasBlocker,
  initialChoices,
  needsAck,
  uploadArchive,
  uploadCustomMod,
  uploadGameWorld,
  waitForExport,
  waitForImport,
  type ImportNoticeView,
  type ModMatchView,
} from './world';
import { json } from '../test/mockApi';

const match = (key: string, state: ModMatchView['state'], extra: Partial<ModMatchView> = {}): ModMatchView => ({
  key,
  state,
  projectId: null,
  projectTitle: null,
  versionId: null,
  versionNumber: null,
  candidates: [],
  selected: state === 'jar' || state === 'jar-known' || state === 'found',
  ...extra,
});

class FakeXHR {
  static instances: FakeXHR[] = [];
  status = 0;
  responseText = '';
  aborted = false;
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  method = '';
  url = '';

  constructor() {
    FakeXHR.instances.push(this);
  }

  static reset(): void {
    FakeXHR.instances = [];
  }

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(): void {}

  send(): void {}

  abort(): void {
    this.aborted = true;
    this.onabort?.();
  }

  succeed(body: unknown, status = 200): void {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }

  fail(): void {
    this.onerror?.();
  }
}

describe('world import helpers', () => {
  it('turns matches and choices into jars to place and projects to install', () => {
    const matches = [
      match('jar:mods/a.jar', 'jar-known'),
      match('jar:mods/b.jar', 'jar'),
      match('fml:jei', 'found', { projectId: 'jei', versionId: 'v1' }),
      match('fml:x', 'ambiguous', { candidates: [{ projectId: 'p1', slug: 'x', title: 'X' }] }),
      match('fml:y', 'not-found'),
      match('jar:mods/c.jar', 'client-only'),
    ];
    const choices = initialChoices(matches);
    choices['jar:mods/b.jar'] = { selected: false, candidate: null };
    choices['fml:x'] = { selected: true, candidate: 'p1' };
    expect(buildSelection(matches, choices)).toEqual({
      jars: ['jar:mods/a.jar'],
      install: [
        { key: 'fml:jei', projectId: 'jei', versionId: 'v1' },
        { key: 'fml:x', projectId: 'p1' },
      ],
    });
  });

  it('only lets the import start when every warning is acknowledged and nothing blocks', () => {
    const notices: ImportNoticeView[] = [
      { code: 'A', level: 'info', text: 'a', needsConfirm: false },
      { code: 'B', level: 'warn', text: 'b', needsConfirm: true },
    ];
    expect(needsAck(notices).map((notice) => notice.code)).toEqual(['B']);
    expect(allAcknowledged(notices, [])).toBe(false);
    expect(allAcknowledged(notices, ['B'])).toBe(true);
    expect(hasBlocker(notices)).toBe(false);
    expect(hasBlocker([...notices, { code: 'C', level: 'error', text: 'c', needsConfirm: false }])).toBe(true);
  });

  it('routes the import wizard', () => {
    expect(parseRoute('/new/world')).toEqual({ name: 'new-world' });
    expect(parseRoute('/new/other').name).toBe('not-found');
  });
});

describe('world upload and polling aborts', () => {
  beforeEach(() => {
    FakeXHR.reset();
    vi.stubGlobal('XMLHttpRequest', FakeXHR);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('rejects uploads immediately on an already aborted signal without opening an XHR', async () => {
    const controller = new AbortController();
    controller.abort();
    const file = new File(['world'], 'world.zip');

    const archiveErr = await uploadArchive(file, null, () => undefined, controller.signal).catch((cause: unknown) => cause);
    const gameErr = await uploadGameWorld(file, 'srv-1', () => undefined, controller.signal).catch((cause: unknown) => cause);
    const modErr = await uploadCustomMod(file, 'srv-1', () => undefined, controller.signal).catch((cause: unknown) => cause);

    expect(isAbort(archiveErr)).toBe(true);
    expect(isAbort(gameErr)).toBe(true);
    expect(isAbort(modErr)).toBe(true);
    expect(FakeXHR.instances).toHaveLength(0);
  });

  it('aborts an in-flight upload and removes the abort listener on completion, error and abort', async () => {
    const file = new File(['world'], 'world.zip');

    // success removes the listener
    const c1 = new AbortController();
    const add1 = vi.spyOn(c1.signal, 'addEventListener');
    const remove1 = vi.spyOn(c1.signal, 'removeEventListener');
    const p1 = uploadArchive(file, 'srv-1', () => undefined, c1.signal);
    FakeXHR.instances[0]?.succeed({ import: { id: 'imp-1', status: 'analyzing' } });
    await expect(p1).resolves.toMatchObject({ id: 'imp-1' });
    expect(add1).toHaveBeenCalledTimes(1);
    expect(remove1).toHaveBeenCalledWith('abort', add1.mock.calls[0]?.[1]);

    // network error removes the listener
    const c2 = new AbortController();
    const add2 = vi.spyOn(c2.signal, 'addEventListener');
    const remove2 = vi.spyOn(c2.signal, 'removeEventListener');
    const p2 = uploadGameWorld(file, 'srv-1', () => undefined, c2.signal);
    FakeXHR.instances[1]?.fail();
    await expect(p2).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(remove2).toHaveBeenCalledWith('abort', add2.mock.calls[0]?.[1]);

    // abort calls xhr.abort() and removes the listener
    const c3 = new AbortController();
    const add3 = vi.spyOn(c3.signal, 'addEventListener');
    const remove3 = vi.spyOn(c3.signal, 'removeEventListener');
    const p3 = uploadArchive(file, null, () => undefined, c3.signal);
    c3.abort();
    const err = await p3.catch((cause: unknown) => cause);
    expect(isAbort(err)).toBe(true);
    expect(FakeXHR.instances[2]?.aborted).toBe(true);
    expect(remove3).toHaveBeenCalledWith('abort', add3.mock.calls[0]?.[1]);
  });

  it('ends waitForImport and waitForExport immediately when the signal is already aborted', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const controller = new AbortController();
    controller.abort();

    const importErr = await waitForImport('imp-1', () => undefined, controller.signal).catch((cause: unknown) => cause);
    const exportErr = await waitForExport('exp-1', () => undefined, controller.signal).catch((cause: unknown) => cause);

    expect(isAbort(importErr)).toBe(true);
    expect(isAbort(exportErr)).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('removes abort listeners after each poll interval and stops polling on abort', async () => {
    vi.useFakeTimers();
    let polls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        polls += 1;
        return json(200, { import: { id: 'imp-1', status: polls < 3 ? 'analyzing' : 'staged' } });
      }),
    );

    const c1 = new AbortController();
    const add1 = vi.spyOn(c1.signal, 'addEventListener');
    const remove1 = vi.spyOn(c1.signal, 'removeEventListener');
    const p1 = waitForImport('imp-1', () => undefined, c1.signal, 100);
    await vi.advanceTimersByTimeAsync(250);
    await expect(p1).resolves.toMatchObject({ status: 'staged' });
    // two sleeps happened between the 3 polls, and both removed their listeners
    const sleepAdds = add1.mock.calls.filter((call) => call[0] === 'abort');
    const sleepRemoves = remove1.mock.calls.filter((call) => call[0] === 'abort');
    expect(sleepAdds.length).toBeGreaterThanOrEqual(2);
    for (const call of sleepAdds) expect(sleepRemoves.some((removed) => removed[1] === call[1])).toBe(true);

    // aborting during sleep stops further export polls
    let exportPolls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        exportPolls += 1;
        return json(200, { export: { id: 'exp-1', status: 'running' } });
      }),
    );
    const c2 = new AbortController();
    const p2 = waitForExport('exp-1', () => undefined, c2.signal, 100).catch((cause: unknown) => cause);
    await vi.advanceTimersByTimeAsync(50);
    expect(exportPolls).toBe(1);
    c2.abort();
    const err = await p2;
    expect(isAbort(err)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(exportPolls).toBe(1);
  });
});
