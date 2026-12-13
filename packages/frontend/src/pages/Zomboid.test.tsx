import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, systemFixture, type MockApi } from '../test/mockApi';

const settings = { profile: 'knox', branch: 'public', udpPort: 16262, adminPassword: 'secret-admin-pw' };
const zomboidServer = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  serverFixture({ game: 'zomboid', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 16261, maxRamMb: 4096, gameSettings: JSON.stringify(settings), status: offline, ...overrides });

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('Project Zomboid wizard', () => {
  it('creates the server with the game, profile, branch and memory', async () => {
    api = mockApi({
      ...baseRoutes(zomboidServer(), systemFixture({ totalMemoryMb: 16384, platform: 'linux' })),
      'POST /api/servers': () => ({ status: 201, body: { server: zomboidServer({ installState: 'installing' }) } }),
      'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }),
    });
    window.history.replaceState(null, '', '/new/zomboid');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'New Project Zomboid server' })).toBeInTheDocument();
    expect(await screen.findByText(/sudo apt install lib32gcc-s1/)).toBeInTheDocument();
    expect(screen.getByText('Not an official Project Zomboid product. Not approved by or associated with The Indie Stone.')).toBeInTheDocument();

    const create = screen.getByRole('button', { name: 'Create and install' });
    expect(create).toBeDisabled();
    await user.type(screen.getByLabelText('Server name'), 'Knox');
    const profile = screen.getByLabelText('Profile name');
    await user.clear(profile);
    await user.type(profile, 'bad name');
    expect(screen.getByText('Letters, digits, _ and - only, at most 64 characters.')).toBeInTheDocument();
    expect(create).toBeDisabled();
    await user.clear(profile);
    await user.type(profile, 'knox');
    await user.click(create);

    expect(api.callsTo('POST /api/servers').map((call) => call.body)).toEqual([{ game: 'zomboid', name: 'Knox', profile: 'knox', branch: 'public', maxRamMb: 4096 }]);
    expect(await screen.findByRole('heading', { name: /^“Survival”/ })).toBeInTheDocument();
  });
});

describe('Project Zomboid settings files', () => {
  it('edits a file as text and saves it', async () => {
    const files = [
      { key: 'ini', label: 'Server settings', description: 'Name, password', path: 'data/Server/knox.ini', format: 'ini', exists: true, sizeBytes: 20 },
      { key: 'sandbox', label: 'Sandbox settings', description: 'World rules', path: 'data/Server/knox_SandboxVars.lua', format: 'lua', exists: false, sizeBytes: 0 },
    ];
    api = mockApi({
      ...baseRoutes(zomboidServer()),
      'GET /api/servers/srv-1/config-files': () => ({ body: { files } }),
      'GET /api/servers/srv-1/config-files/ini': () => ({ body: { file: files[0], text: 'PublicName=Knox\n' } }),
      'GET /api/servers/srv-1/config-files/sandbox': () => ({ body: { file: files[1], text: '' } }),
      'PUT /api/servers/srv-1/config-files/ini': (call) => ({ body: { file: files[0], text: (call.body as { text: string }).text } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/files');
    const user = userEvent.setup();
    render(<App />);
    const editor = await screen.findByLabelText('Text of Server settings');
    await vi.waitFor(() => expect(editor).toHaveValue('PublicName=Knox\n'));
    expect(screen.getByText('data/Server/knox.ini')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save file' })).toBeDisabled();
    await user.clear(editor);
    await user.type(editor, 'PublicName=Louisville');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save file' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.callsTo('PUT /api/servers/srv-1/config-files/ini').map((call) => call.body)).toEqual([{ text: 'PublicName=Louisville' }]);

    await user.click(screen.getByRole('tab', { name: 'Sandbox settings' }));
    expect(await screen.findByText(/This file does not exist yet/)).toBeInTheDocument();
  });

  const twoFiles = (text: string, server = zomboidServer()): void => {
    const file = (key: string, label: string) => ({ key, label, description: '', path: `data/${key}`, format: 'ini', exists: true, sizeBytes: 1 });
    const files = [file('ini', 'Server settings'), file('sandbox', 'Sandbox settings')];
    api = mockApi({
      ...baseRoutes(server),
      'GET /api/servers/srv-1/config-files': () => ({ body: { files } }),
      'GET /api/servers/srv-1/config-files/ini': () => ({ body: { file: files[0], text } }),
      'GET /api/servers/srv-1/config-files/sandbox': () => ({ body: { file: files[1], text: 'sandbox' } }),
      'PUT /api/servers/srv-1/config-files/ini': (call) => ({ body: { file: files[0], text: (call.body as { text: string }).text } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/files');
  };

  it('asks in its own dialog before changes are lost, for another file and for another page', async () => {
    twoFiles('A=1');
    const user = userEvent.setup();
    render(<App />);
    const editor = await screen.findByLabelText('Text of Server settings');
    await vi.waitFor(() => expect(editor).toHaveValue('A=1'));
    await user.type(editor, '2');

    await user.click(screen.getByRole('tab', { name: 'Sandbox settings' }));
    let dialog = await screen.findByRole('dialog', { name: 'Discard the changes?' });
    expect(dialog).toHaveTextContent('Server settings has changes');
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(editor).toHaveValue('A=12');

    await user.click(screen.getByRole('link', { name: 'Console' }));
    dialog = await screen.findByRole('dialog', { name: 'Discard the changes?' });
    expect(window.location.pathname).toBe('/servers/srv-1/files');
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));

    await user.click(screen.getByRole('tab', { name: 'Sandbox settings' }));
    await user.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Discard changes' }));
    await vi.waitFor(() => expect(screen.getByLabelText('Text of Sandbox settings')).toHaveValue('sandbox'));
    // nothing is unsaved any more
    await user.click(screen.getByRole('link', { name: 'Console' }));
    expect(window.location.pathname).toBe('/servers/srv-1/console');
    expect(api.callsTo('PUT /api/servers/srv-1/config-files/ini')).toHaveLength(0);
  });

  it('saves with Ctrl+S, finds text with Ctrl+F and shows the position of the cursor', async () => {
    twoFiles('Port=1\nName=x\nport=2');
    const user = userEvent.setup();
    render(<App />);
    const editor = await screen.findByLabelText<HTMLTextAreaElement>('Text of Server settings');
    await vi.waitFor(() => expect(editor).toHaveValue('Port=1\nName=x\nport=2'));
    await user.click(editor);
    editor.setSelectionRange(0, 0);
    await user.keyboard('{Control>}f{/Control}');
    const find = await screen.findByRole('textbox', { name: 'Find in this file' });
    expect(find).toHaveFocus();
    await user.type(find, 'port');
    expect(await screen.findByText('1 of 2, line 1')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(await screen.findByText('2 of 2, line 3')).toBeInTheDocument();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([14, 18]);
    expect(await screen.findByText('Line 3, column 1')).toBeInTheDocument();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(await screen.findByText('1 of 2, line 1')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(editor).toHaveFocus();
    expect(screen.queryByRole('textbox', { name: 'Find in this file' })).toBeNull();

    // without changes there is nothing to save
    await user.keyboard('{Control>}s{/Control}');
    expect(api.callsTo('PUT /api/servers/srv-1/config-files/ini')).toHaveLength(0);
    await user.type(editor, '3');
    await user.keyboard('{Control>}s{/Control}');
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(api.callsTo('PUT /api/servers/srv-1/config-files/ini').map((call) => call.body)).toEqual([{ text: 'Port=1\nName=x\nport=23' }]);
  });

  it('keeps the search text when Ctrl+F is pressed in the find bar, and takes over a new selection', async () => {
    twoFiles('Port=1\nName=x\nport=2\nName=y');
    const user = userEvent.setup();
    render(<App />);
    const editor = await screen.findByLabelText<HTMLTextAreaElement>('Text of Server settings');
    await vi.waitFor(() => expect(editor).toHaveValue('Port=1\nName=x\nport=2\nName=y'));
    await user.click(editor);
    editor.setSelectionRange(0, 0);
    await user.keyboard('{Control>}f{/Control}');
    const find = await screen.findByRole('textbox', { name: 'Find in this file' });
    await user.type(find, 'port=9');
    await user.keyboard('{Control>}f{/Control}');
    expect(find).toHaveValue('port=9');
    // "Escape" also works on the buttons of the bar
    await user.click(screen.getByRole('button', { name: 'Close the search' }));
    editor.focus();
    editor.setSelectionRange(21, 25);
    await user.keyboard('{Control>}f{/Control}');
    expect(await screen.findByRole('textbox', { name: 'Find in this file' })).toHaveValue('Name');
    expect(await screen.findByText('2 of 2, line 4')).toBeInTheDocument();
    expect(editor.selectionStart).toBe(21);
    act(() => screen.getByRole('button', { name: 'Next match' }).focus());
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('textbox', { name: 'Find in this file' })).toBeNull();
  });

  it('is read-only while the server runs', async () => {
    mockApi({
      ...baseRoutes(zomboidServer({ status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 16261 } })),
      'GET /api/servers/srv-1/config-files': () => ({ body: { files: [{ key: 'ini', label: 'Server settings', description: '', path: 'data/Server/knox.ini', format: 'ini', exists: true, sizeBytes: 1 }] } }),
      'GET /api/servers/srv-1/config-files/ini': () => ({ body: { file: { key: 'ini' }, text: 'A=1\n' } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/files');
    render(<App />);
    expect(await screen.findByText(/Stop the server to change its settings files/)).toBeInTheDocument();
    expect(await screen.findByLabelText('Text of Server settings')).toHaveAttribute('readonly');
  });
});

describe('Project Zomboid Steam Workshop', () => {
  it('adds an item with its suggested mod id and map, orders the lists and saves them', async () => {
    const item = (id: string, title: string, modIds: string[], mapFolders: string[] = []) => ({ id, found: true, title, previewUrl: null, sizeBytes: 1024, updatedAt: 1, modIds, mapFolders, forZomboid: true });
    api = mockApi({
      ...baseRoutes(zomboidServer()),
      'GET /api/servers/srv-1/workshop': () => ({ body: { items: [item('111', 'Brita', ['Brita'])], mods: ['Brita'], maps: ['Muldraugh, KY'], detailsError: null } }),
      'GET /api/workshop/lookup': () => ({ body: { item: item('222', 'Raven Creek', ['RavenCreek'], ['RavenCreek']) } }),
      'PUT /api/servers/srv-1/workshop': (call) => {
        const body = call.body as { items: string[]; mods: string[]; maps: string[] };
        return { body: { items: body.items.map((id) => item(id, id === '111' ? 'Brita' : 'Raven Creek', [])), mods: body.mods, maps: body.maps, detailsError: null } };
      },
    });
    window.history.replaceState(null, '', '/servers/srv-1/workshop');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('Brita', { selector: 'p' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Workshop id or link'), 'https://steamcommunity.com/sharedfiles/filedetails/?id=222');
    await user.click(screen.getByRole('button', { name: 'Add' }));
    expect(await screen.findByText('Raven Creek', { selector: 'p' })).toBeInTheDocument();
    expect(api.callsTo('GET /api/workshop/lookup')[0]?.url).toContain('q=https%3A%2F%2Fsteamcommunity.com');
    const mods = screen.getByRole('list', { name: 'Mod ids' });
    expect(within(mods).getAllByRole('listitem').map((row) => row.textContent)).toEqual(['Brita', 'RavenCreek']);
    await user.click(screen.getByRole('button', { name: 'Move Raven Creek up' }));
    await user.click(screen.getByRole('button', { name: 'Save lists' }));
    expect(await screen.findByText(/The server downloads the items on its next start/)).toBeInTheDocument();
    expect(api.callsTo('PUT /api/servers/srv-1/workshop').map((call) => call.body)).toEqual([{ items: ['222', '111'], mods: ['Brita', 'RavenCreek'], maps: ['RavenCreek', 'Muldraugh, KY'] }]);
  });
});

describe('Project Zomboid backups', () => {
  it('offers backups without the Minecraft options, also while running (the server saves first)', async () => {
    const api = mockApi({
      ...baseRoutes(zomboidServer({ status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 16261 } })),
      'GET /api/servers/srv-1/backups': () => ({ body: { backups: [], schedule: { mode: 'off', intervalHours: null, times: [], everyDays: 1, timeZone: 'UTC', keepLast: 7, includeConfig: false, nextRunAt: null }, totalBytes: 0, freeBytes: null, running: false, whileRunning: 'save' } }),
      'POST /api/servers/srv-1/backups': () => ({ status: 202, body: { backup: { id: 'b1', serverId: 'srv-1', kind: 'manual', status: 'running', fileName: 'b1.tar.gz', sizeBytes: 0, rawBytes: 0, includesConfig: false, levelName: 'servertest', worlds: [], note: null, error: null, createdAt: '2025-03-01T10:00:00.000Z', finishedAt: null } } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/backups');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText(/it saves the world first/)).toBeInTheDocument();
    expect(screen.queryByText(/Include configuration files/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create backup' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    expect(screen.queryByText(/Restart the server for the backup/)).not.toBeInTheDocument();
  });
});

describe('Project Zomboid players', () => {
  it('lists online players, sends a kick at once and asks before a ban', async () => {
    const online = { ...offline, state: 'online', pid: 1, startedAt: 1, port: 16261, players: ['Rick'] };
    api = mockApi({
      ...baseRoutes(zomboidServer({ status: online })),
      'GET /api/servers/srv-1/game-players': () => ({
        body: {
          online: ['Rick'],
          count: null,
          running: true,
          actions: [
            { id: 'kick', label: 'Kick', confirm: false },
            { id: 'ban', label: 'Ban', confirm: true },
          ],
        },
      }),
      'POST /api/servers/srv-1/game-players/kick': () => ({ body: { sent: 'kickuser "Rick"' } }),
      'POST /api/servers/srv-1/game-players/ban': () => ({ body: { sent: 'banuser "Negan"' } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/players');
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Kick Rick' }));
    expect(await screen.findByText('Sent: kickuser "Rick"')).toBeInTheDocument();

    await user.type(screen.getByLabelText('Player name'), 'Negan');
    await user.click(within(screen.getByRole('region', { name: 'Player by name' })).getByRole('button', { name: 'Ban' }));
    const dialog = await screen.findByRole('dialog', { name: 'Ban: Negan?' });
    expect(api.callsTo('POST /api/servers/srv-1/game-players/ban')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Ban' }));
    expect(await screen.findByText('Sent: banuser "Negan"')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/game-players/ban').map((call) => call.body)).toEqual([{ name: 'Negan' }]);
  });
});

describe('Project Zomboid server page', () => {
  it('has the console and its own settings only, with the ports and the hidden admin password', async () => {
    api = mockApi({
      ...baseRoutes(zomboidServer()),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
      'PATCH /api/servers/srv-1': () => ({ body: { server: zomboidServer({ maxRamMb: 4096, autoStart: true }), restartRequired: false } }),
    });
    window.history.replaceState(null, '', '/servers/srv-1/config');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Survival' })).toBeInTheDocument();
    expect(screen.getByText('Steam branch public')).toBeInTheDocument();
    expect(screen.getByText('Join localhost:16261')).toHaveAttribute('title', 'UDP 16261 and 16262');
    const nav = screen.getByRole('navigation', { name: /sections/i });
    expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['Overview', 'Console', 'Players', 'Mods', 'World & backups', 'Settings']);
    expect(within(screen.getByRole('navigation', { name: 'Parts of Settings' })).getAllByRole('link').map((link) => link.textContent)).toEqual(['General', 'Settings files']);

    expect(await screen.findByText('data/Server/knox.ini')).toBeInTheDocument();
    expect(screen.queryByText('secret-admin-pw')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(screen.getByText('secret-admin-pw')).toBeInTheDocument();

    await user.click(screen.getByRole('switch', { name: 'Start with WorldFoundry' }));
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved. The change applies on the next start.')).toBeInTheDocument();
    expect(api.callsTo('PATCH /api/servers/srv-1').map((call) => call.body)).toEqual([{ maxRamMb: 4096, minRamMb: 1024, autoStart: true }]);
  });

  it('shows the game in the overview instead of a Minecraft version', async () => {
    mockApi(baseRoutes(zomboidServer()));
    window.history.replaceState(null, '', '/');
    render(<App />);
    const list = await screen.findByRole('list', { name: 'Servers' });
    const row = within(list).getByRole('link', { name: /Survival/ }).closest('li') as HTMLElement;
    expect(within(row).getByText('Project Zomboid')).toBeInTheDocument();
    expect(within(row).queryByText(/Minecraft/)).not.toBeInTheDocument();
  });
});
