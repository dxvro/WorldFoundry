import { act, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../auth/AuthProvider';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from '../test/mockApi';
import { INSTALL_LOG_BATCH_MS, LiveProvider, useLive } from './LiveProvider';
import type { LiveState } from './reducer';

const UPDATE_BODY = {
  currentVersion: '0.1.0',
  installMode: 'service',
  installModeNote: null,
  installModeNoteRef: null,
  lastCheckErrorRef: null,
  canApplyReasonRef: null,
  errorRef: null,
  checksEnabled: true,
  autoCheck: true,
  channel: 'stable',
  repo: 'dxvro/WorldFoundry',
  countdownSeconds: 60,
  checking: false,
  lastCheckAt: null,
  lastCheckError: null,
  latest: null,
  updateAvailable: false,
  canApply: false,
  canApplyReason: null,
  phase: 'idle',
  progress: null,
  error: null,
  job: null,
  history: [],
  plan: null,
};

let api: MockApi;
let latestState: LiveState;
let renders = 0;

function Probe(): ReactNode {
  const { state } = useLive();
  latestState = state;
  renders += 1;
  return null;
}

function mount(): ReturnType<typeof render> {
  api = mockApi({
    ...baseRoutes(serverFixture()),
    'GET /api/system/update': () => ({ body: UPDATE_BODY }),
  });
  return render(
    <AuthProvider>
      <LiveProvider>
        <Probe />
      </LiveProvider>
    </AuthProvider>,
  );
}

describe('LiveProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    renders = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('loads the list without waiting for the socket and again on every open', async () => {
    const view = mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.callsTo('GET /api/servers')).toHaveLength(1);
    expect(api.callsTo('GET /api/system/update')).toHaveLength(1);
    expect(latestState.servers).toHaveLength(1);

    // an event between the first answer and the open socket would be lost without this load
    await act(async () => {
      FakeSocket.last.open();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.callsTo('GET /api/servers')).toHaveLength(2);
    expect(api.callsTo('GET /api/system/update')).toHaveLength(2);

    await act(async () => {
      FakeSocket.last.drop();
      await vi.advanceTimersByTimeAsync(2000);
      FakeSocket.last.open();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(api.callsTo('GET /api/servers')).toHaveLength(3);
    expect(api.callsTo('GET /api/system/update')).toHaveLength(3);
    view.unmount();
  });

  it('batches install.log events over ~100 ms into one state update', async () => {
    const view = mount();
    await act(async () => {
      FakeSocket.last.open();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(latestState.servers).not.toBeNull();
    expect(latestState.update).not.toBeNull();
    const before = renders;

    act(() => {
      for (let seq = 0; seq < 20; seq += 1) {
        FakeSocket.last.receive({ type: 'install.log', serverId: 'srv-1', line: `Line ${seq}`, seq, time: 1000 + seq });
      }
    });
    expect(latestState.installs['srv-1']).toBeUndefined();
    expect(renders).toBe(before);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INSTALL_LOG_BATCH_MS - 1);
    });
    expect(latestState.installs['srv-1']).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(latestState.installs['srv-1']?.log).toHaveLength(20);
    expect(latestState.installs['srv-1']?.log[0]?.text).toBe('Line 0');
    expect(latestState.installs['srv-1']?.log[19]?.text).toBe('Line 19');
    expect(renders).toBe(before + 1);
    view.unmount();
  });

  it('flushes buffered install.log lines before another event of the same server without flushing other servers', async () => {
    const view = mount();
    await act(async () => {
      FakeSocket.last.open();
      await vi.advanceTimersByTimeAsync(0);
    });

    act(() => {
      FakeSocket.last.receive({ type: 'install.log', serverId: 'srv-1', line: 'a0', seq: 0, time: 1000 });
      FakeSocket.last.receive({ type: 'install.log', serverId: 'srv-2', line: 'b0', seq: 0, time: 1000 });
      FakeSocket.last.receive({ type: 'install.progress', serverId: 'srv-1', phase: 'download', percent: 50, message: 'Downloading', messageRef: null });
    });
    expect(latestState.installs['srv-1']).toMatchObject({ phase: 'download', log: [{ seq: 0, text: 'a0' }] });
    // srv-2 stays buffered until its own event or the batch timer
    expect(latestState.installs['srv-2']).toBeUndefined();

    // deleting srv-1 must flush its pending log first so a later timer does not recreate installs['srv-1']
    act(() => {
      FakeSocket.last.receive({ type: 'install.log', serverId: 'srv-1', line: 'a1', seq: 1, time: 1001 });
      FakeSocket.last.receive({ type: 'server.changed', serverId: 'srv-1', reason: 'deleted' });
    });
    expect(latestState.installs['srv-1']).toBeUndefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(INSTALL_LOG_BATCH_MS);
    });
    expect(latestState.installs['srv-1']).toBeUndefined();
    expect(latestState.installs['srv-2']?.log).toEqual([{ seq: 0, time: 1000, text: 'b0' }]);
    view.unmount();
  });

  it('clears the install.log batch timer on unmount', async () => {
    const view = mount();
    await act(async () => {
      FakeSocket.last.open();
      await vi.advanceTimersByTimeAsync(0);
    });
    act(() => {
      FakeSocket.last.receive({ type: 'install.log', serverId: 'srv-1', line: 'late', seq: 0, time: 1000 });
    });
    const before = renders;
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(INSTALL_LOG_BATCH_MS * 5);
    });
    expect(renders).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});
