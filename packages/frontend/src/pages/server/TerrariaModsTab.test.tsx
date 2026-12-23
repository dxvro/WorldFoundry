import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import type { TerrariaMod, TerrariaModsView } from '../../lib/endpoints';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';

const terraria = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  serverFixture({ game: 'terraria', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: JSON.stringify({ world: 'World', program: 'tmodloader' }), status: offline, ...overrides });
const storage: TerrariaMod = { name: 'MagicStorage', displayName: 'Magic Storage', version: '0.7', side: 'both', workshopId: '2563309347', enabled: true, updatedAt: 1000, neededBy: [] };
const lib: TerrariaMod = { ...storage, name: 'SerousCommonLib', displayName: 'Serous Lib', version: '1.0.6', workshopId: '2908170107', neededBy: ['Magic Storage'] };
const LIST = 'GET /api/servers/srv-1/terraria-mods';

let api: MockApi;
let view: TerrariaModsView;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/workshop');
  view = { tmodloader: true, version: '2026.10.3.1', programUpdated: false, mods: [], own: [], task: null };
});
afterEach(() => vi.unstubAllGlobals());

const show = (routes: Parameters<typeof mockApi>[0] = {}, server = terraria()): ReturnType<typeof userEvent.setup> => {
  api = mockApi({ ...baseRoutes(server), [LIST]: () => ({ body: view }), ...routes });
  render(<App />);
  return userEvent.setup();
};

describe('the mods of a Terraria server', () => {
  it('a vanilla server is sent to its settings, and nothing can be installed', async () => {
    view = { ...view, tmodloader: false, version: null };
    show();
    const nav = await screen.findByRole('navigation', { name: /sections/i });
    expect(within(nav).getByRole('link', { name: 'Mods' })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText('Mods need tModLoader')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open settings' })).toHaveAttribute('href', '/servers/srv-1/config');
    expect(screen.queryByLabelText('Workshop link or id')).toBeNull();
  });

  it('installs a mod by its link and shows what came with it', async () => {
    const user = show({
      'POST /api/servers/srv-1/terraria-mods': () => {
        view = { ...view, mods: [storage, lib] };
        return { status: 201, body: { mods: [storage, lib], unchecked: ['Magic Storage'] } };
      },
    });
    expect(await screen.findByText('No mods installed yet.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Workshop of tModLoader' })).toHaveAttribute('href', 'https://steamcommunity.com/app/1281930/workshop/');
    expect(screen.getByText(/Players need tModLoader themselves/)).toBeInTheDocument();
    expect(screen.getByText(/run with the same rights as the server/)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Workshop link or id'), 'https://steamcommunity.com/sharedfiles/filedetails/?id=2563309347');
    await user.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText('Installed: Magic Storage 0.7, Serous Lib 1.0.6')).toBeInTheDocument();
    expect(screen.getByText(/required items on the Workshop page could not be read for: Magic Storage/)).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/terraria-mods')[0]?.body).toEqual({ item: 'https://steamcommunity.com/sharedfiles/filedetails/?id=2563309347' });
    const list = await screen.findByRole('list', { name: 'Installed mods' });
    expect(within(list).getByText('SerousCommonLib 1.0.6 · needed by Magic Storage')).toBeInTheDocument();
    expect(within(list).getAllByRole('link', { name: 'Open on the Workshop' })[0]).toHaveAttribute('href', 'https://steamcommunity.com/sharedfiles/filedetails/?id=2563309347');
    expect(screen.getByLabelText('Workshop link or id')).toHaveValue('');
  });

  it('names the mod that is missing', async () => {
    const user = show({ 'POST /api/servers/srv-1/terraria-mods': () => ({ status: 422, body: { error: { code: 'TMOD_REFERENCE_MISSING', message: 'x', params: { name: 'Magic Storage', missing: 'SerousCommonLib' } } } }) });
    await user.type(await screen.findByLabelText('Workshop link or id'), '2563309347');
    await user.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText(/"Magic Storage" needs the mod SerousCommonLib, which is not installed/)).toBeInTheDocument();
    expect(screen.getByLabelText('Workshop link or id')).toHaveValue('2563309347');
  });

  it('switches off, removes, and explains a refusal', async () => {
    view.mods = [storage, lib];
    const user = show({
      'PATCH /api/servers/srv-1/terraria-mods/MagicStorage': () => ({ body: { changed: ['MagicStorage'] } }),
      'DELETE /api/servers/srv-1/terraria-mods/SerousCommonLib': () => ({ status: 409, body: { error: { code: 'MOD_REQUIRED_BY_OTHERS', message: 'x', params: { name: 'Serous Lib', dependents: 'Magic Storage' } } } }),
      'DELETE /api/servers/srv-1/terraria-mods/MagicStorage': () => ({ body: { removed: 'MagicStorage' } }),
    });
    await user.click(await screen.findByRole('switch', { name: 'Load Magic Storage' }));
    expect(await screen.findByText('No longer loaded from the next start: Magic Storage')).toBeInTheDocument();
    expect(api.callsTo('PATCH /api/servers/srv-1/terraria-mods/MagicStorage')[0]?.body).toEqual({ enabled: false });
    await user.click(screen.getByRole('button', { name: 'Remove Serous Lib' }));
    expect(await screen.findByText(/required by other mods: Magic Storage/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove Magic Storage' }));
    expect(await screen.findByText(/^Magic Storage was removed/)).toBeInTheDocument();
  });

  it('checks for updates and installs one or all; says what is wrong with a mod', async () => {
    view = { ...view, programUpdated: true, mods: [storage, { ...lib, side: 'client', incomplete: true }], own: [{ file: 'Mine.tmod', name: null, version: null, enabled: true }] };
    const user = show({
      'GET /api/servers/srv-1/terraria-mods/updates': () => ({ body: { updates: ['MagicStorage', 'SerousCommonLib'], gone: ['SerousCommonLib'] } }),
      'POST /api/servers/srv-1/terraria-mods/update': ({ body }) => ({ body: { mods: (body as { name?: string }).name === undefined ? [lib] : [storage], unchecked: [] } }),
    });
    expect(await screen.findByText(/^tModLoader has been updated/)).toBeInTheDocument();
    expect(screen.getByText('Only for players: it does nothing on the server.')).toBeInTheDocument();
    expect(screen.getByText('Not completely installed. Update it or remove it.')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Your own files' })).getByText('This file is not a readable mod.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check for updates' }));
    expect(await screen.findByText('2 mods have an update.')).toBeInTheDocument();
    expect(screen.getByText(/^No longer on the Workshop/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Update Magic Storage' }));
    await user.click(await screen.findByRole('button', { name: 'Install 1 update' }));
    expect(await screen.findByText('Installed: Serous Lib 1.0.6')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Install \d/ })).toBeNull();
    expect(api.callsTo('POST /api/servers/srv-1/terraria-mods/update').map((call) => call.body)).toEqual([{ name: 'MagicStorage' }, {}]);
  });

  it('is locked while the server runs', async () => {
    view.mods = [storage];
    show({}, terraria({ status: { ...offline, state: 'online', pid: 1 } }));
    expect(await screen.findByText('Stop the server to change its mods.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Magic Storage' })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Load Magic Storage' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Check for updates' })).toBeEnabled();
  });

  it('shows the step of a change until it has ended', async () => {
    view = { ...view, task: { step: 'download', names: ['Magic Storage'] } };
    show();
    expect(await screen.findByText('Downloading from the Steam Workshop … Now: Magic Storage')).toBeInTheDocument();
    expect(screen.getByLabelText('Workshop link or id')).toBeDisabled();
    view = { ...view, task: null, mods: [storage] };
    expect(await screen.findByRole('button', { name: 'Remove Magic Storage' }, { timeout: 5000 })).toBeEnabled();
    expect(screen.queryByText(/Downloading from/)).toBeNull();
  });

  it('asks for the installation of tModLoader first', async () => {
    view = { ...view, version: null };
    show({ 'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }) }, terraria({ installState: 'pending' }));
    expect(await screen.findByText(/^tModLoader is not installed yet/)).toBeInTheDocument();
    expect(screen.getByLabelText('Workshop link or id')).toBeDisabled();
  });
});
