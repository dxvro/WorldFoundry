import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, systemFixture, type Handler, type MockApi } from '../test/mockApi';

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

const valheim = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  serverFixture({ game: 'valheim', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 2456, gameSettings: JSON.stringify({ world: 'Dedicated', password: 'secret1', public: false, crossplay: false, queryPort: 2457 }), status: offline, ...overrides });

describe('the newer games', () => {
  it('creates a Valheim server with the fields of the game', async () => {
    api = mockApi({
      ...baseRoutes(valheim()),
      'POST /api/servers': () => ({ status: 201, body: { server: valheim({ installState: 'installing' }) } }),
      'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }),
    });
    window.history.replaceState(null, '', '/new/valheim');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'New Valheim server' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Server name'), 'Midgard');
    await user.clear(screen.getByLabelText('World name'));
    await user.type(screen.getByLabelText('World name'), 'Yggdrasil');
    await user.type(screen.getByLabelText('Password'), 'odin-rules');
    await user.click(screen.getByRole('switch', { name: 'Show in the public server list' }));
    await user.click(screen.getByRole('button', { name: 'Create server' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers')).toHaveLength(1));
    expect(api.callsTo('POST /api/servers')[0]?.body).toEqual({ game: 'valheim', name: 'Midgard', world: 'Yggdrasil', password: 'odin-rules', public: true, crossplay: false });
    expect(await screen.findByRole('heading', { name: /Survival/ })).toBeInTheDocument();
  });

  describe('Astroneer', () => {
    const settings = { maxPlayers: 8, password: '', ownerName: 'Bob', publicIp: '', encryption: true, rconPort: 1234, rconPassword: 'console-secret' };
    const astroneer = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      serverFixture({ game: 'astroneer', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 8777, gameSettings: JSON.stringify(settings), status: offline, ...overrides });

    it('creates a server and explains the address, the owner and the encryption', async () => {
      api = mockApi({ ...baseRoutes(astroneer(), systemFixture({ platform: 'linux' })), 'POST /api/servers': () => ({ status: 201, body: { server: astroneer({ installState: 'installing' }) } }), 'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }) });
      window.history.replaceState(null, '', '/new/astroneer');
      const user = userEvent.setup();
      render(<App />);
      expect(await screen.findByRole('heading', { name: 'New Astroneer server' })).toBeInTheDocument();
      expect(await screen.findByText(/only a Windows server\. On Linux WorldFoundry runs it through GE-Proton/)).toBeInTheDocument();
      await user.type(screen.getByLabelText('Server name'), 'Sylva');
      await user.type(screen.getByLabelText('Owner (Steam name)'), 'Bob');
      expect(screen.getByLabelText('Owner (Steam name)')).toHaveAccessibleDescription(/first player who joins becomes the owner/);
      expect(screen.getByLabelText('Public address')).toHaveAccessibleDescription(/Leave empty.*api\.ipify\.org.*UDP port/);
      expect(screen.getByLabelText('Player limit')).toHaveAttribute('max', '8');
      expect(screen.getByRole('switch', { name: 'Network encryption' })).toBeChecked();
      expect(screen.getByText(/%LOCALAPPDATA%\\Astro\\Saved\\Config\\WindowsNoEditor\\Engine\.ini.*net\.AllowEncryption=False/)).toBeInTheDocument();
      const consent = screen.queryByRole('checkbox');
      if (consent !== null) await user.click(consent);
      await user.click(screen.getByRole('button', { name: 'Create server' }));
      await waitFor(() => expect(api.callsTo('POST /api/servers')[0]?.body).toEqual({ game: 'astroneer', name: 'Sylva', maxPlayers: 8, password: '', ownerName: 'Bob', publicIp: '', encryption: true }));
    });

    it('shows the public address to join, and only the port while it is not known', async () => {
      const withAddress = astroneer({ gameSettings: JSON.stringify({ ...settings, publicIp: '8.8.8.8' }) });
      api = mockApi(baseRoutes(withAddress));
      window.history.replaceState(null, '', '/servers/srv-1');
      const { unmount } = render(<App />);
      expect(await screen.findByRole('button', { name: 'Copy address 8.8.8.8:8777' })).toBeInTheDocument();
      unmount();
      api = mockApi(baseRoutes(astroneer()));
      render(<App />);
      expect(await screen.findByText('Port 8777')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^Copy address/ })).not.toBeInTheDocument();
    });

    it('changes the settings later, and speaks of no mods', async () => {
      api = mockApi({ ...baseRoutes(astroneer()), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: astroneer() } }) });
      window.history.replaceState(null, '', '/servers/srv-1/config');
      const user = userEvent.setup();
      render(<App />);
      await user.type(await screen.findByLabelText('Public address'), '8.8.8.8');
      await user.click(screen.getByRole('switch', { name: 'Network encryption' }));
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body).toEqual({ publicIp: '8.8.8.8', encryption: false }));
      expect(await screen.findByRole('heading', { name: 'Update the server' })).toBeInTheDocument();
      expect(screen.queryByText(/Mods made for the old version/)).not.toBeInTheDocument();
      const areas = within(screen.getByRole('navigation', { name: 'Server sections' })).getAllByRole('link').map((link) => link.textContent);
      expect(areas).toEqual(['Overview', 'Console', 'Players', 'World & backups', 'Settings']);
    });
  });

  it('shows seed and size of 7 Days to Die only for random worlds', async () => {
    mockApi(baseRoutes(valheim()));
    window.history.replaceState(null, '', '/new/sevendays');
    const user = userEvent.setup();
    render(<App />);
    const world = await screen.findByLabelText('World');
    expect(screen.queryByLabelText('Seed (RWG)')).not.toBeInTheDocument();
    await user.selectOptions(world, 'RWG');
    expect(screen.getByLabelText('Seed (RWG)')).toHaveValue('WorldFoundry');
    expect(screen.getByLabelText('World size (RWG)')).toHaveValue('6144');
  });

  it('changes the game settings of a stopped server and only sends what changed', async () => {
    api = mockApi({ ...baseRoutes(valheim()), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: valheim() } }) });
    window.history.replaceState(null, '', '/servers/srv-1/config');
    const user = userEvent.setup();
    render(<App />);
    const world = await screen.findByLabelText('World name');
    expect(world).toHaveValue('Dedicated');
    await user.clear(world);
    await user.type(world, 'Niflheim');
    await user.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body).toEqual({ world: 'Niflheim' });
    expect(await screen.findByText('Saved. The change applies on the next start.')).toBeInTheDocument();
  });

  describe('the server program of Terraria', () => {
    // from before there was a choice, so without the field
    const terraria = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
      serverFixture({ game: 'terraria', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: JSON.stringify({ world: 'World', size: 2, difficulty: 0, maxPlayers: 8, password: '', version: '1458' }), status: offline, ...overrides });

    it('is vanilla in the create wizard unless tModLoader is chosen', async () => {
      api = mockApi({ ...baseRoutes(terraria()), 'POST /api/servers': () => ({ status: 201, body: { server: terraria({ installState: 'installing' }) } }), 'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }) });
      window.history.replaceState(null, '', '/new/terraria');
      const user = userEvent.setup();
      render(<App />);
      const program = await screen.findByLabelText('Server program');
      expect(program).toHaveValue('vanilla');
      expect(screen.getByText(/Players need tModLoader too/)).toBeInTheDocument();
      await user.type(screen.getByLabelText('Server name'), 'Land');
      await user.selectOptions(program, 'tModLoader');
      const consent = screen.queryByRole('checkbox');
      if (consent !== null) await user.click(consent);
      await user.click(screen.getByRole('button', { name: 'Create server' }));
      await waitFor(() => expect(api.callsTo('POST /api/servers')[0]?.body).toMatchObject({ game: 'terraria', name: 'Land', program: 'tmodloader' }));
    });

    it.each(['installed', 'failed'])('says that the server has to be installed again after a change (%s before)', async (installState) => {
      api = mockApi({ ...baseRoutes(terraria({ installState })), 'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: terraria({ installState: 'pending' }) } }) });
      window.history.replaceState(null, '', '/servers/srv-1/config');
      const user = userEvent.setup();
      render(<App />);
      const program = await screen.findByLabelText('Server program');
      expect(program).toHaveValue('vanilla');
      await user.selectOptions(program, 'tModLoader');
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      expect(await screen.findByText(/start the installation at the top of this page/)).toBeInTheDocument();
      expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body).toEqual({ program: 'tmodloader' });
    });
  });

  it('saves planned restart times with the warning lead and switches them off again', async () => {
    const planned = { times: ['04:00', '16:00'], timeZone: 'UTC', warnMinutes: 10 };
    api = mockApi({
      ...baseRoutes(valheim()),
      'PATCH /api/servers/srv-1': () => ({ body: { server: valheim({ restartSchedule: planned, nextRestartAt: '2026-01-01T04:00:00.000Z' }), restartRequired: false } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/config');
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('switch', { name: 'Restart at set times' }));
    const times = screen.getByLabelText('Times of day');
    await user.clear(times);
    await user.type(times, '16:00, 4:00, banana');
    expect(screen.getByText(/Please enter the times as hours and minutes/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save restarts and limits' })).toBeDisabled();
    await user.clear(times);
    await user.type(times, '16:00, 4:00');
    await user.selectOptions(screen.getByLabelText('Warn the players'), '10 minutes before');
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    const body = api.callsTo('PATCH /api/servers/srv-1')[0]?.body as { restartSchedule: { times: string[]; warnMinutes: number; timeZone: string } };
    expect(body.restartSchedule).toMatchObject({ times: ['04:00', '16:00'], warnMinutes: 10 });
    expect(typeof body.restartSchedule.timeZone).toBe('string');
  });

  it('locks the game settings while the server runs', async () => {
    mockApi(baseRoutes(valheim({ status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 2456 } })));
    window.history.replaceState(null, '', '/servers/srv-1/config');
    render(<App />);
    expect(await screen.findByText('Stop the server to change these settings.')).toBeInTheDocument();
    expect(screen.getByLabelText('World name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
  });

  it('keeps the CurseForge mod ids of ARK: Survival Ascended', async () => {
    const asa = serverFixture({ game: 'asa', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: JSON.stringify({ map: 'TheIsland_WP', maxPlayers: 20, password: '', adminPassword: 'admin-pw-123', rconPort: 27020, mods: ['928793'] }), status: offline });
    api = mockApi({ ...baseRoutes(asa), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: asa } }) });
    window.history.replaceState(null, '', '/servers/srv-1/workshop');
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Mods (CurseForge)' })).closest('section') as HTMLElement;
    expect(within(section).getByText('928793')).toBeInTheDocument();
    await user.type(within(section).getByLabelText('CurseForge project id'), '900062');
    await user.click(within(section).getByRole('button', { name: 'Add mod' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body).toEqual({ mods: ['928793', '900062'] }));
    await user.type(within(section).getByLabelText('CurseForge project id'), 'abc');
    expect(within(section).getByText('A project id has digits only.')).toBeInTheDocument();
  });

  describe('BattlEye of ARK: Survival Ascended', () => {
    const NAME = 'BattlEye (anti-cheat)';
    // system null: the request is never answered
    const open = (settings: Record<string, unknown>, system: Handler | null): void => {
      const asa = serverFixture({ game: 'asa', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: JSON.stringify({ map: 'TheIsland_WP', maxPlayers: 20, password: '', adminPassword: 'admin-pw-123', rconPort: 27020, mods: [], ...settings }), status: offline });
      api = mockApi({ ...baseRoutes(asa), ...(system === null ? {} : { 'GET /api/system': system }), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: asa } }) });
      const answer = globalThis.fetch;
      if (system === null) vi.stubGlobal('fetch', (input: string, init?: RequestInit) => (/^\/api\/system(\?|$)/.test(input) ? new Promise(() => undefined) : answer(input, init)));
      window.history.replaceState(null, '', '/servers/srv-1/config');
      render(<App />);
    };
    const save = async (user: ReturnType<typeof userEvent.setup>): Promise<unknown> => {
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')).toHaveLength(1));
      return api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body;
    };

    it('can be switched on when WorldFoundry runs on Windows', async () => {
      open({}, () => ({ body: systemFixture({ platform: 'win32' }) }));
      const user = userEvent.setup();
      const toggle = await screen.findByRole('switch', { name: NAME });
      await waitFor(() => expect(toggle).toBeEnabled());
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(/Every player then has to start the game with BattlEye/)).toBeInTheDocument();
      expect(screen.queryByText(/Not available here/)).not.toBeInTheDocument();
      await user.click(toggle);
      expect(await save(user)).toEqual({ battleye: true });
    });

    it.each([{}, { battleye: true }])('is off and locked with the reason on Linux, and the other fields can be saved (stored: %o)', async (settings) => {
      open(settings, () => ({ body: systemFixture({ platform: 'linux' }) }));
      const user = userEvent.setup();
      expect(await screen.findByText(/Not available here: this WorldFoundry does not run on a Windows computer/)).toBeInTheDocument();
      const toggle = screen.getByRole('switch', { name: NAME });
      expect(toggle).toBeDisabled();
      expect(toggle).not.toBeChecked();
      await user.selectOptions(screen.getByLabelText('Map'), 'Ragnarok_WP');
      expect(await save(user)).toEqual({ map: 'Ragnarok_WP' });
    });

    it('is locked while the system is unknown', async () => {
      open({}, () => ({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'x' } } }));
      expect(await screen.findByText(/could not find out whether it runs on Windows/)).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: NAME })).toBeDisabled();
    });

    it('is locked while the system is loading', async () => {
      open({}, null);
      expect(await screen.findByText(/Checking whether WorldFoundry runs on Windows/)).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: NAME })).toBeDisabled();
    });
  });

  describe('Crossplay of ARK: Survival Ascended', () => {
    const NAME = 'Allow crossplay';
    const open = (settings: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}): void => {
      const asa = serverFixture({
        game: 'asa',
        loader: 'vanilla',
        mcVersion: '',
        loaderVersion: null,
        port: 7777,
        gameSettings: JSON.stringify({ map: 'TheIsland_WP', maxPlayers: 20, password: '', adminPassword: 'admin-pw-123', rconPort: 27020, mods: [], ...settings }),
        status: offline,
        ...overrides,
      });
      api = mockApi({ ...baseRoutes(asa), 'PATCH /api/servers/srv-1/game-settings': () => ({ body: { server: asa } }) });
      window.history.replaceState(null, '', '/servers/srv-1/crossplay');
      render(<App />);
    };

    it('is on when the field is missing and switching it off sends { crossplay: false }', async () => {
      open();
      const user = userEvent.setup();
      const toggle = await screen.findByRole('switch', { name: NAME });
      const nav = screen.getByRole('navigation', { name: 'Server sections' });
      expect(within(nav).getByRole('link', { name: 'Crossplay' })).toHaveAttribute('href', '/servers/srv-1/crossplay');
      expect(toggle).toBeChecked();
      expect(screen.getByText(/Steam, Microsoft Store\/Game Pass PC, Xbox and PlayStation 5/)).toBeInTheDocument();
      expect(screen.getByText(/every mod of the server is also available for their console/)).toBeInTheDocument();
      await user.click(toggle);
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(/Only players on Steam can join/)).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Save settings' }));
      await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')).toHaveLength(1));
      expect(api.callsTo('PATCH /api/servers/srv-1/game-settings')[0]?.body).toEqual({ crossplay: false });
      expect(await screen.findByText('Saved. The change applies on the next start.')).toBeInTheDocument();
      await user.click(toggle);
      expect(screen.queryByText('Saved. The change applies on the next start.')).not.toBeInTheDocument();
    });

    it('shows stored false as off', async () => {
      open({ crossplay: false });
      const toggle = await screen.findByRole('switch', { name: NAME });
      expect(toggle).not.toBeChecked();
      expect(screen.getByText(/Only players on Steam can join/)).toBeInTheDocument();
    });

    it('locks the switch and save button while the server runs', async () => {
      open({}, { status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 7777 } });
      expect(await screen.findByText('Stop the server to change these settings.')).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: NAME })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Save settings' })).toBeDisabled();
    });

    it('does not show a Crossplay area for a Valheim server', async () => {
      mockApi(baseRoutes(valheim()));
      window.history.replaceState(null, '', '/servers/srv-1/config');
      render(<App />);
      const nav = await screen.findByRole('navigation', { name: 'Server sections' });
      expect(within(nav).queryByRole('link', { name: 'Crossplay' })).not.toBeInTheDocument();
    });
  });
});
