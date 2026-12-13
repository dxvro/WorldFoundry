import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture, systemFixture, type MockApi } from '../test/mockApi';

const on = { enabled: false, available: true, reason: null, signals: true };
let api: MockApi;
function setup(sandbox: Record<string, unknown>, server: Record<string, unknown> = {}): void {
  const fixture = { ...serverFixture(), ...server };
  api = mockApi({
    ...baseRoutes(fixture),
    'GET /api/system': () => ({ body: systemFixture({ sandbox }) }),
    'PUT /api/system/sandbox': ({ body }) => ({ body: { sandbox: { ...sandbox, ...(body as object) } } }),
    'GET /api/servers/srv-1/properties': () => ({ body: { exists: false, properties: { 'server-port': 25565, gamemode: 'survival', difficulty: 'easy', 'white-list': false, 'max-players': 20, 'view-distance': 10, 'online-mode': true, motd: 'x' }, extra: {} } }),
    'PATCH /api/servers/srv-1': (call) => ({ body: { server: { ...fixture, ...(call.body as object) }, restartRequired: false } }),
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('isolation of the game servers', () => {
  it('is switched on on the System page', async () => {
    window.history.replaceState(null, '', '/system/access');
    setup(on);
    const user = userEvent.setup();
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: /Isolate all game servers/ });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(api.callsTo('PUT /api/system/sandbox').map((call) => call.body)).toEqual([{ enabled: true }]);
    expect(await screen.findByText('Saved. Each server follows at its next start.')).toBeInTheDocument();
    expect(toggle).toBeChecked();
  });

  it('says why it is not available, and that servers run without it', async () => {
    window.history.replaceState(null, '', '/system/access');
    setup({ enabled: true, available: false, reason: 'kernel', signals: false });
    render(<App />);
    expect(await screen.findByText(/It needs Linux 5\.19.*It is switched on, but the servers run without it/)).toBeInTheDocument();
    // it can still be switched off
    expect(screen.getByRole('switch', { name: /Isolate all game servers/ })).toBeEnabled();
  });

  it('can be set for one server', async () => {
    window.history.replaceState(null, '', '/servers/srv-1/config');
    setup({ ...on, enabled: true });
    const user = userEvent.setup();
    render(<App />);
    const choice = await screen.findByLabelText('Isolation');
    expect(choice).toHaveDisplayValue('As set on the System page (on)');
    await user.selectOptions(choice, 'Never isolated');
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1').map((call) => call.body)).toEqual([{ sandbox: false }]));
  });
});
