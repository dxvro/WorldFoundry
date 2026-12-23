import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';

const valheimServer = (): Record<string, unknown> =>
  serverFixture({ game: 'valheim', name: 'Midgard', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 2456, gameSettings: JSON.stringify({ world: 'Dedicated', password: 'odin-rules', public: false, crossplay: false, queryPort: 2457 }), status: offline });

const epicLoot = { fullName: 'RandyKnapp-EpicLoot', name: 'EpicLoot', version: '0.16.0', dependency: false, requires: { 'denikson-BepInExPack_Valheim': '5.4.2360' } };
const bepinex = { fullName: 'denikson-BepInExPack_Valheim', name: 'BepInExPack Valheim', version: '5.4.2360', dependency: true, requires: {} };

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/thunderstore');
});
afterEach(() => vi.unstubAllGlobals());

describe('Thunderstore tab', () => {
  it('searches, marks the side a mod runs on and installs a mod with its dependencies', async () => {
    let installed = false;
    api = mockApi({
      ...baseRoutes(valheimServer()),
      'GET /api/servers/srv-1/thunderstore/mods': () => ({ body: { mods: installed ? [epicLoot, bepinex] : [], bepinex: installed } }),
      'GET /api/servers/srv-1/thunderstore/search': () => ({
        body: {
          hits: [
            { fullName: 'RandyKnapp-EpicLoot', name: 'EpicLoot', owner: 'RandyKnapp', summary: 'Loot and enchanting', icon: null, downloads: 2467576, serverSide: true, clientSide: true, installed },
            { fullName: 'RandyKnapp-EquipmentAndQuickSlots', name: 'EquipmentAndQuickSlots', owner: 'RandyKnapp', summary: 'Slots', icon: null, downloads: 1661047, serverSide: false, clientSide: true, installed: false },
          ],
          total: 2,
          offset: 0,
          limit: 20,
        },
      }),
      'POST /api/servers/srv-1/thunderstore/mods': () => {
        installed = true;
        return { status: 201, body: { installed: [epicLoot, bepinex] } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const nav = await screen.findByRole('navigation', { name: /sections/i });
    expect(within(nav).getByRole('link', { name: 'Mods' })).toHaveAttribute('aria-current', 'page');
    expect(await screen.findByText('No mods installed yet.')).toBeInTheDocument();
    expect(screen.getByText(/BepInEx comes with the first mod/)).toBeInTheDocument();
    expect(screen.getByText(/^Valheim mods come from Thunderstore.*Players need the same mods/)).toBeInTheDocument();
    expect(await screen.findByText('Only for players: it does nothing on the server.')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open on Thunderstore' })[0]).toHaveAttribute('href', 'https://thunderstore.io/c/valheim/p/RandyKnapp/EpicLoot/');

    await user.selectOptions(screen.getByLabelText('Order'), 'newest');
    expect(api.callsTo('GET /api/servers/srv-1/thunderstore/search').at(-1)?.url).toContain('ordering=newest');

    await user.click(await screen.findByRole('button', { name: 'Install EpicLoot' }));
    expect(await screen.findByText('Installed: EpicLoot 0.16.0, BepInExPack Valheim 5.4.2360')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/thunderstore/mods').map((call) => call.body)).toEqual([{ fullName: 'RandyKnapp-EpicLoot' }]);
    const list = await screen.findByRole('list', { name: 'Installed mods' });
    expect(within(list).getByText('denikson-BepInExPack_Valheim 5.4.2360 · needed by other mods')).toBeInTheDocument();
    expect(screen.getByText(/BepInEx is installed/)).toBeInTheDocument();
  });

  it('V Rising: links to its own community and says who needs the mods and that the first start takes long', async () => {
    api = mockApi({
      ...baseRoutes(
        serverFixture({
          game: 'vrising',
          name: 'Castle',
          loader: 'vanilla',
          mcVersion: '',
          loaderVersion: null,
          port: 9876,
          gameSettings: JSON.stringify({ saveName: 'world1', maxPlayers: 40, password: '', mode: 'StandardPvP', difficulty: 'Difficulty_Normal', public: false, queryPort: 9877, rconPort: 9900, rconPassword: 'secret-secret-12' }),
          status: offline,
        }),
      ),
      'GET /api/servers/srv-1/thunderstore/mods': () => ({ body: { mods: [{ fullName: 'zfolmt-Bloodcraft', name: 'Bloodcraft', version: '1.0.0', dependency: false, requires: {}, incomplete: true }], bepinex: false } }),
      'GET /api/servers/srv-1/thunderstore/search': () => ({
        body: { hits: [{ fullName: 'odjit-KindredCommands', name: 'KindredCommands', owner: 'odjit', summary: 'Commands', icon: null, downloads: 100, serverSide: true, clientSide: false, installed: false }], total: 1, offset: 0, limit: 20 },
      }),
      'POST /api/servers/srv-1/thunderstore/mods': () => ({ status: 422, body: { error: { code: 'THUNDERSTORE_WRONG_LOADER', message: 'x', params: { name: 'denikson-BepInExPack_Valheim' } } } }),
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('link', { name: 'Open on Thunderstore' })).toHaveAttribute('href', 'https://thunderstore.io/c/v-rising/p/odjit/KindredCommands/');
    expect(screen.getByText(/^V Rising mods come from Thunderstore.*Most mods run on the server only.*marked "Players".*several minutes/)).toBeInTheDocument();
    expect(screen.queryByText(/Players need the same mods/)).toBeNull();
    expect(await screen.findByText('Not completely installed. Install it again or remove it.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Install KindredCommands' }));
    expect(await screen.findByText('"denikson-BepInExPack_Valheim" is the BepInEx pack of another game, so this mod does not work on this server.')).toBeInTheDocument();
  });

  it('shows the list of mods again after an installation failed', async () => {
    let failed = false;
    api = mockApi({
      ...baseRoutes(valheimServer()),
      'GET /api/servers/srv-1/thunderstore/mods': () => ({ body: { mods: failed ? [{ ...epicLoot, incomplete: true }] : [], bepinex: false } }),
      'GET /api/servers/srv-1/thunderstore/search': () => ({
        body: { hits: [{ fullName: 'RandyKnapp-EpicLoot', name: 'EpicLoot', owner: 'RandyKnapp', summary: 'Loot', icon: null, downloads: 1, serverSide: true, clientSide: true, installed: false }], total: 1, offset: 0, limit: 20 },
      }),
      'POST /api/servers/srv-1/thunderstore/mods': () => {
        failed = true;
        return { status: 422, body: { error: { code: 'THUNDERSTORE_TOO_MANY', message: 'x' } } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('No mods installed yet.')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Install EpicLoot' }));
    expect(await screen.findByText('Not completely installed. Install it again or remove it.')).toBeInTheDocument();
    expect(screen.getByText('The mod needs too many dependencies to install them at once.')).toBeInTheDocument();
  });
});
