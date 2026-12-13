import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, serverFixture } from '../../test/mockApi';

const terraria = { game: 'terraria', name: 'Land', loader: 'vanilla', mcVersion: '', port: 7777, gameSettings: JSON.stringify({ world: 'World', size: 2, difficulty: 0, maxPlayers: 8, password: '', version: '1458' }) };
const update = { supported: true, version: '1458', updatedAt: '2026-12-01T10:00:00.000Z', canCheck: true, latest: null };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/config');
});
afterEach(() => vi.unstubAllGlobals());

const section = async (): Promise<HTMLElement> => (await screen.findByRole('heading', { name: 'Update the server' })).closest('section') as HTMLElement;

describe('updating the program of a game server', () => {
  it('checks for a newer version and updates with a backup by default', async () => {
    const sent: unknown[] = [];
    mockApi({
      ...baseRoutes(serverFixture(terraria)),
      'GET /api/servers/srv-1/update': ({ url }) => ({ body: { update: { ...update, latest: url.includes('check=true') ? '1460' : null } } }),
      'POST /api/servers/srv-1/update': ({ body }) => {
        sent.push(body);
        return { status: 202, body: { server: serverFixture(terraria) } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const box = await section();
    expect(await within(box).findByText('1458')).toBeInTheDocument();
    await user.click(within(box).getByRole('button', { name: 'Check for an update' }));
    expect(await within(box).findByText('Version 1460 is available.')).toBeInTheDocument();
    await user.click(within(box).getByRole('button', { name: 'Update now' }));
    await waitFor(() => expect(sent).toEqual([{ backup: true }]));
  });

  it('says why the last update failed and that the server still works', async () => {
    mockApi({
      ...baseRoutes(serverFixture({ ...terraria, installError: 'terraria.org did not answer' })),
      'GET /api/servers/srv-1/update': () => ({ body: { update } }),
    });
    render(<App />);
    const box = await section();
    expect(within(box).getByText('terraria.org did not answer')).toBeInTheDocument();
    expect(within(box).getByText('The server still has a complete program and can be started.')).toBeInTheDocument();
  });
});
