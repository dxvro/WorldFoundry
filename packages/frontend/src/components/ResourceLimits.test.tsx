import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture, systemFixture, type MockApi } from '../test/mockApi';

let api: MockApi;
function setup(resourceLimits: Record<string, unknown> = { available: true, reason: null }): void {
  api = mockApi({
    ...baseRoutes(serverFixture()),
    'GET /api/system': () => ({ body: systemFixture({ resourceLimits }) }),
    'GET /api/servers/srv-1/properties': () => ({ body: { exists: false, properties: { 'server-port': 25565, gamemode: 'survival', difficulty: 'easy', 'white-list': false, 'max-players': 20, 'view-distance': 10, 'online-mode': true, motd: 'x' }, extra: {} } }),
    'PATCH /api/servers/srv-1': (call) => ({ body: { server: { ...serverFixture(), ...(call.body as object) }, restartRequired: false } }),
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/config');
});
afterEach(() => vi.unstubAllGlobals());

describe('memory and CPU limits', () => {
  it('saves both limits, and only what differs from the stored values', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    const memory = await screen.findByLabelText('Memory limit (MB)');
    const cpu = screen.getByLabelText('CPU limit (%)');
    await user.type(memory, '6144');
    await user.type(cpu, '150');
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1').map((call) => call.body)).toEqual([{ memoryLimitMb: 6144, cpuLimitPercent: 150 }]);

    // the stored server (no limits) did not change in this fake: an emptied memory field equals it and is not sent
    await user.clear(memory);
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1').at(-1)?.body).toEqual({ cpuLimitPercent: 150 }));
  });

  it('does not save values out of range', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await user.type(await screen.findByLabelText('CPU limit (%)'), '5');
    expect(screen.getByText(/Please enter whole numbers/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save restarts and limits' })).toBeDisabled();
  });

  it('says why limits do not work on this computer', async () => {
    setup({ available: false, reason: 'not-delegated' });
    render(<App />);
    expect(await screen.findByText('Limits are not available on this computer')).toBeInTheDocument();
    expect(screen.getByText(/Delegate=/)).toBeInTheDocument();
  });
});
