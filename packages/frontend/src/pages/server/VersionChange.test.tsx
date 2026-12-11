import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from '../../test/mockApi';

const preview = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  mcVersion: '1.21.4',
  loader: 'fabric',
  loaderVersion: '0.16.10',
  currentMcVersion: '1.21.1',
  worldVersion: '1.21.1',
  worldOrder: 'older',
  modrinthAvailable: true,
  mods: [
    { modId: 'm1', name: 'Lithium', fileName: 'lithium.jar', status: 'update', newVersionNumber: '0.15', enabled: true, requires: [] },
    { modId: 'm2', name: 'Old Lib', fileName: 'old.jar', status: 'missing', newVersionNumber: null, enabled: true, requires: [] },
    { modId: 'm3', name: 'Addon', fileName: 'addon.jar', status: 'dependent', newVersionNumber: null, enabled: true, requires: ['Old Lib'] },
    { modId: 'm4', name: 'Own', fileName: 'own.jar', status: 'unknown', newVersionNumber: null, enabled: true, requires: [] },
  ],
  ...overrides,
});

let api: MockApi;
function setup(previewBody: Record<string, unknown>): void {
  api = mockApi({
    ...baseRoutes(serverFixture()),
    'GET /api/servers/srv-1/properties': () => ({ body: { exists: false, properties: { 'server-port': 25565, gamemode: 'survival', difficulty: 'easy', 'white-list': false, 'max-players': 20, 'view-distance': 10, 'online-mode': true, motd: 'x' }, extra: {} } }),
    'GET /api/loaders/fabric/mc-versions': () => ({ body: { mcVersions: [{ id: '1.21.4', type: 'release' }, { id: '1.21.1', type: 'release' }] } }),
    'GET /api/servers/srv-1/version/preview': () => ({ body: { preview: previewBody } }),
    'GET /api/servers/srv-1/version/job': () => ({ body: { job: null } }),
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/config');
});
afterEach(() => vi.unstubAllGlobals());

const section = async (): Promise<HTMLElement> => (await screen.findByRole('heading', { name: 'Minecraft version' })).closest('section') as HTMLElement;

describe('changing the Minecraft version', () => {
  it('shows what happens to the mods and creates a copy on the new version', async () => {
    setup(preview());
    const user = userEvent.setup();
    render(<App />);
    const box = await section();
    await user.click(await within(box).findByRole('button', { name: 'Check' }));
    const mods = await within(box).findByRole('list', { name: 'Mods on the new version' });
    expect(within(mods).getByText('is updated to 0.15')).toBeInTheDocument();
    expect(within(mods).getByText('no version for it: is switched off')).toBeInTheDocument();
    expect(within(mods).getByText('needs Old Lib: is switched off')).toBeInTheDocument();
    expect(within(mods).getByText('cannot be checked (own file, or CurseForge without an API key): please check it yourself')).toBeInTheDocument();

    await user.click(within(box).getByRole('radio', { name: /Create a copy on the new version/ }));
    const nameField = within(box).getByLabelText('Name of the new server');
    expect(nameField).toHaveValue('Survival (1.21.4)');
    api.set('POST /api/servers/srv-1/version', () => ({ status: 202, body: { job: { serverId: 'srv-1', mode: 'copy', status: 'running', phase: 'copy', result: null, error: null, errorRef: null } } }));
    api.set('GET /api/servers/srv-1/version/job', () => ({
      body: {
        job: {
          serverId: 'srv-1',
          mode: 'copy',
          status: 'done',
          phase: 'install',
          result: { mode: 'copy', serverId: 'srv-2', safetyBackupId: null, mods: { updated: ['Lithium'], disabled: [{ name: 'Old Lib', reason: 'incompatible', requires: [] }] }, warnings: [], warningRefs: [] },
          error: null,
          errorRef: null,
        },
      },
    }));
    await user.click(within(box).getByRole('button', { name: 'Create copy on 1.21.4' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/version')).toHaveLength(1));
    expect(api.callsTo('POST /api/servers/srv-1/version')[0]?.body).toEqual({ mcVersion: '1.21.4', mode: 'copy', name: 'Survival (1.21.4)' });
    expect(await within(box).findByText('Updated mods: Lithium', {}, { timeout: 4000 })).toBeInTheDocument();
    expect(within(box).getByText('Old Lib (no version for the new Minecraft version)')).toBeInTheDocument();
    expect(within(box).getByRole('link', { name: 'Open the new server' })).toHaveAttribute('href', '/servers/srv-2');
  });

  it('refuses a downgrade before anything can be started', async () => {
    setup(preview({ mcVersion: '1.21.1', worldVersion: '1.21.4', worldOrder: 'newer' }));
    const user = userEvent.setup();
    render(<App />);
    const box = await section();
    await user.click(await within(box).findByRole('button', { name: 'Check' }));
    expect(await within(box).findByText('Not possible: this would be a downgrade')).toBeInTheDocument();
    expect(within(box).queryByRole('button', { name: /Move to/ })).toBeNull();
  });
});

describe('mod updates in the notification bell', () => {
  it('links to the Mods page of a server with updates', async () => {
    mockApi({ ...baseRoutes(serverFixture({ modUpdates: { count: 2, projects: ['Sodium', 'Lithium'], checkedAt: '2026-12-08T10:00:00.000Z' } })) });
    window.history.replaceState(null, '', '/');
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: /Notifications/ }));
    expect(await screen.findByRole('link', { name: '2 mod updates for "Survival"' })).toHaveAttribute('href', '/servers/srv-1/mods');
  });
});
