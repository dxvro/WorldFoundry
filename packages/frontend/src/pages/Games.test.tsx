import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, gamesFixture, mockApi, offline, serverFixture, type MockApi } from '../test/mockApi';

const MINECRAFT = 'Not an official Minecraft product. Not approved by or associated with Mojang or Microsoft.';
const ZOMBOID = 'Not an official Project Zomboid product. Not approved by or associated with The Indie Stone.';
const ARK = 'Not an official ARK product. Not approved by or associated with Studio Wildcard or Snail Games.';

let api: MockApi;
const open = (path: string, routes: Record<string, Parameters<MockApi['set']>[1]> = {}): void => {
  api = mockApi({
    ...baseRoutes(serverFixture({ status: offline })),
    'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
    'GET /api/loaders': () => ({ body: { loaders: [] } }),
    ...routes,
  });
  window.history.replaceState(null, '', path);
  render(<App />);
};

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('games page', () => {
  it('lists every game with its disclaimer, rights holders, license and mod sources', async () => {
    open('/games');
    expect(await screen.findByRole('heading', { name: 'Games', level: 1 })).toBeInTheDocument();
    const cards = await screen.findAllByTestId('game-card');
    expect(cards).toHaveLength(4);

    const minecraft = within(cards[0] as HTMLElement);
    expect(minecraft.getByRole('heading', { name: 'Minecraft: Java Edition' })).toBeInTheDocument();
    expect(minecraft.getByText(MINECRAFT)).toBeInTheDocument();
    expect(minecraft.getByText('Available')).toBeInTheDocument();
    expect(minecraft.getByText('1 server')).toBeInTheDocument();
    expect(minecraft.getByText('Downloaded from the official source at installation')).toBeInTheDocument();
    expect(minecraft.getByText('Game: 25565 (TCP)')).toBeInTheDocument();
    expect(minecraft.getByRole('link', { name: 'Modrinth' })).toHaveAttribute('href', 'https://modrinth.com');
    // a source that needs a key says so: WorldFoundry ships none
    expect(minecraft.getByText('own API key needed')).toBeInTheDocument();
    expect(minecraft.queryByText('In progress')).toBeNull();
    expect(minecraft.getByRole('link', { name: 'License of Minecraft: Java Edition' })).toHaveAttribute('rel', expect.stringContaining('noopener'));

    const zomboid = within(cards[1] as HTMLElement);
    expect(zomboid.getByText(ZOMBOID)).toBeInTheDocument();
    expect(zomboid.getByText('Downloaded with SteamCMD (app 1, anonymous login)')).toBeInTheDocument();
    expect(zomboid.getByRole('button', { name: 'Create a server' })).toBeInTheDocument();

    const ark = within(cards[3] as HTMLElement);
    expect(ark.getByText(ARK)).toBeInTheDocument();
    expect(ark.getByText('Planned')).toBeInTheDocument();
    expect(ark.queryByRole('button', { name: 'Create a server' })).not.toBeInTheDocument();

    expect(screen.getByRole('heading', { name: 'Trademarks and affiliation' })).toBeInTheDocument();
  });

  it('says so when the list cannot be loaded, and loads it again on request', async () => {
    const working = baseRoutes({})['GET /api/games'];
    open('/games', { 'GET /api/games': () => ({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'boom' } } }) });
    expect(await screen.findByText('The list of games could not be loaded')).toBeInTheDocument();
    expect(screen.queryByTestId('game-card')).not.toBeInTheDocument();
    if (working !== undefined) api.set('GET /api/games', working);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findAllByTestId('game-card')).toHaveLength(4);
  });
});

describe('a game without mods in WorldFoundry', () => {
  const withoutMods = () => {
    const { games } = gamesFixture() as { games: Array<Record<string, unknown>> };
    return { body: { games: [...games, { ...games[1], id: 'astroneer', name: 'Astroneer', disclaimer: 'Not an official Astroneer product.', summary: 'What Astroneer is about.', modSources: [] }] } };
  };

  it('says so on the page of games', async () => {
    open('/games', { 'GET /api/games': withoutMods });
    const cards = await screen.findAllByTestId('game-card');
    const facts = within(cards[4] as HTMLElement);
    expect(facts.getByText('Mods').nextElementSibling).toHaveTextContent(/^None in WorldFoundry$/);
    expect(facts.queryByRole('list')).not.toBeInTheDocument();
    expect(within(cards[1] as HTMLElement).queryByText('None in WorldFoundry')).not.toBeInTheDocument();
  });

  it('names no sources where a game is chosen', async () => {
    open('/new', { 'GET /api/games': withoutMods });
    const choice = await screen.findByRole('link', { name: /Astroneer/ });
    expect(choice).toHaveAttribute('href', '/new/astroneer');
    expect(choice).not.toHaveTextContent('Mods');
    expect(screen.getByRole('link', { name: /Project Zomboid/ })).toHaveTextContent('Mods: Steam Workshop');
  });
});

describe('new server', () => {
  it('offers the available game as a link and shows the planned one without a link', async () => {
    open('/new');
    expect(await screen.findByRole('heading', { name: 'New server' })).toBeInTheDocument();
    const list = await screen.findByRole('list', { name: 'Games' });
    expect(within(list).getByRole('link', { name: /Minecraft: Java Edition/ })).toHaveAttribute('href', '/new/minecraft');
    expect(within(list).getByRole('link', { name: /Project Zomboid/ })).toHaveAttribute('href', '/new/zomboid');
    expect(within(list).queryByRole('link', { name: /ARK/ })).not.toBeInTheDocument();
    expect(within(list).getByText('ARK: Survival Evolved')).toBeInTheDocument();
    expect(within(list).getByText(ARK)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Minecraft server from an existing world' })).toHaveAttribute('href', '/new/world');
  });

  it('finds a game by a word of its name or summary, shows its size and says when nothing matches', async () => {
    open('/new');
    const user = userEvent.setup();
    const list = await screen.findByRole('list', { name: 'Games' });
    expect(within(list).getAllByTestId('game-tile')).toHaveLength(4);
    expect(within(list).getByText('What Satisfactory is about.')).toBeInTheDocument();
    expect(within(list).getAllByText('about 5 GB disk')).toHaveLength(4);
    const search = screen.getByRole('searchbox', { name: 'Find a game' });
    await user.type(search, 'zom');
    expect(within(screen.getByRole('list', { name: 'Games' })).getAllByRole('listitem')).toHaveLength(1);
    expect(screen.getByRole('link', { name: /Project Zomboid/ })).toHaveAttribute('href', '/new/zomboid');
    await user.clear(search);
    await user.type(search, 'satisfactory about');
    expect(within(screen.getByRole('list', { name: 'Games' })).getAllByRole('listitem')).toHaveLength(1);
    await user.clear(search);
    await user.type(search, 'tetris');
    expect(screen.queryByRole('list', { name: 'Games' })).not.toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('No game matches "tetris".');
  });

  it('opens the wizard of the chosen game, with the disclaimer of that game', async () => {
    open('/new');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('link', { name: /Minecraft: Java Edition/ }));
    expect(await screen.findByLabelText('Server name')).toBeInTheDocument();
    expect(window.location.pathname).toBe('/new/minecraft');
    expect(screen.getByText(MINECRAFT)).toBeInTheDocument();
  });
});

describe('servers and their game', () => {
  it('shows the game of each server in the overview and groups the menu by game', async () => {
    open('/');
    const list = await screen.findByRole('list', { name: 'Servers' });
    const row = within(list).getByRole('link', { name: /Survival/ }).closest('li') as HTMLElement;
    expect(within(row).getByText(/Minecraft 1\.21/)).toBeInTheDocument();
    expect(within(row).getByTestId('game-tile')).toBeInTheDocument();
    // the menu groups the servers by game as well, so servers with the same name stay apart
    const menu = screen.getByRole('complementary');
    const menuGroup = within(menu).getByRole('group', { name: 'Minecraft: Java Edition servers' });
    expect(within(menuGroup).getByText('Minecraft')).toBeInTheDocument();
    expect(within(menuGroup).getByRole('link', { name: /Survival/ })).toHaveAttribute('href', '/servers/srv-1');
  });

  it('shows the disclaimer of the game on the page of a server', async () => {
    open('/servers/srv-1');
    expect(await screen.findByRole('heading', { name: 'Survival' })).toBeInTheDocument();
    expect(await screen.findByText(MINECRAFT)).toBeInTheDocument();
  });
});

describe('mod store', () => {
  const storeRoutes = {
    'GET /api/servers/srv-1/mods': () => ({ body: { mods: [] } }),
    'GET /api/servers/srv-1/mods/search': () => ({ body: { hits: [], total: 0, offset: 0, limit: 20, totalHits: 0 } }),
    'GET /api/modrinth/categories': () => ({ body: { categories: [] } }),
  };

  it('points to the System page while no CurseForge key is set', async () => {
    const user = userEvent.setup();
    open('/servers/srv-1/store', storeRoutes);
    await user.click(await screen.findByRole('button', { name: 'CurseForge' }));
    expect(await screen.findByText('CurseForge needs an API key')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Go to System > Integrations' })).toHaveAttribute('href', '/system/integrations');
  });

  it('searches CurseForge and installs a project, but not one the author keeps on the website', async () => {
    const user = userEvent.setup();
    const hit = (id: number, name: string, downloadable: boolean) => ({
      id,
      name,
      summary: `${name} summary`,
      author: 'someone',
      downloads: 1200,
      iconUrl: null,
      websiteUrl: `https://www.curseforge.com/minecraft/mc-mods/${name.toLowerCase()}`,
      downloadable,
      installed: false,
    });
    open('/servers/srv-1/store', {
      ...storeRoutes,
      'GET /api/system/curseforge': () => ({ body: { configured: true } }),
      'GET /api/servers/srv-1/curseforge/search': () => ({ body: { hits: [hit(11, 'Lithium', true), hit(12, 'Locked', false)], total: 2, offset: 0, limit: 20 } }),
      'POST /api/servers/srv-1/curseforge/install': () => ({
        status: 201,
        body: { installed: [{ id: 'm1', name: 'Lithium', versionNumber: '1.0.0', projectId: 'cf:11', isDependency: false }] },
      }),
    });
    await user.click(await screen.findByRole('button', { name: 'CurseForge' }));
    expect(await screen.findByText('Lithium')).toBeInTheDocument();
    expect(screen.getByLabelText('Locked can only be downloaded on the CurseForge website')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Install Locked' })).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Install Lithium' }));
    expect(await screen.findByText('Installed: Lithium 1.0.0')).toBeInTheDocument();
    expect(screen.getByLabelText('Lithium is installed')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/curseforge/install').map((call) => call.body)).toEqual([{ modId: 11 }]);
  });
});
