import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, json, mockApi, offline, serverFixture, type MockApi } from '../test/mockApi';

const survival = serverFixture({ id: 'srv-1', name: 'Survival', status: offline });
const creative = serverFixture({
  id: 'srv-2',
  name: 'Creative',
  status: { ...offline, state: 'online', pid: 42, startedAt: Date.now() - 60_000, players: ['Alex', 'Steve'] },
});
const skyblock = serverFixture({
  id: 'srv-3',
  name: 'Skyblock',
  status: { ...offline, state: 'online', pid: 43, startedAt: Date.now() - 60_000, players: [] },
});

function setup(
  servers: Array<Record<string, unknown>> = [survival, creative, skyblock],
  routes: Record<string, Parameters<typeof mockApi>[0][string]> = {},
): MockApi {
  return mockApi({
    ...baseRoutes(servers[0] ?? survival),
    'GET /api/servers': () => ({ body: { servers } }),
    ...routes,
  });
}

describe('ShellSearch actions', () => {
  beforeEach(() => {
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows labelled groups with icons, supports arrow/Escape navigation, and updates aria-activedescendant', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'sur');

    const listbox = screen.getByRole('listbox', { name: 'Search results' });
    const serversGroup = within(listbox).getByRole('group', { name: 'Servers' });
    const actionsGroup = within(listbox).getByRole('group', { name: 'Actions' });
    expect(within(serversGroup).getAllByRole('option').map((option) => option.textContent)).toEqual(['SurvivalMinecraft: Java Edition']);
    expect(within(actionsGroup).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Start: Survival',
      'Back up now: Survival',
      'Open console: Survival',
    ]);

    const options = within(listbox).getAllByRole('option');
    // every action option carries an aria-hidden icon beside its text
    for (const option of within(actionsGroup).getAllByRole('option')) {
      expect(option.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    }

    expect(search).toHaveAttribute('aria-activedescendant', options[0]?.id);
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowDown}');
    expect(search).toHaveAttribute('aria-activedescendant', options[1]?.id);
    expect(options[1]).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(search).toHaveAttribute('aria-activedescendant', options[options.length - 1]?.id);

    // first Escape clears the query and closes the list
    await user.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('never runs an action when pressing Enter on an empty or whitespace query', async () => {
    const api = setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.click(search);
    await user.keyboard('{Enter}');
    await user.type(search, '   {Enter}');

    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(window.location.pathname).toBe('/');
  });

  it('starts a server from search, updates live state via awaitStatus, and announces the result', async () => {
    const api = setup();
    api.set('POST /api/servers/srv-1/start', () => ({ body: { status: { ...offline, state: 'starting' }, warnings: [] } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'start sur');
    const option = within(screen.getByRole('listbox', { name: 'Search results' })).getByRole('option', { name: 'Start: Survival' });
    expect(option).toHaveAttribute('aria-selected', 'true');

    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/start')).toHaveLength(1));

    // live region announces the outcome
    const status = (await screen.findByText('Starting “Survival”.')).closest('[role="status"]') as HTMLElement;
    expect(status).toBeInTheDocument();
    // sidebar server description reflects the updated state from awaitStatus
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    expect(within(nav).getByRole('link', { name: 'Survival' })).toHaveAccessibleDescription('Survival: Starting');
  });

  it('never runs an action twice on a double Enter or while already in flight', async () => {
    setup();
    const mocked = globalThis.fetch;
    let startCalls = 0;
    let resolveStart!: (response: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST' && String(input).endsWith('/api/servers/srv-1/start')) {
          startCalls += 1;
          return new Promise<Response>((resolve) => {
            resolveStart = resolve;
          });
        }
        return mocked(input, init);
      }),
    );

    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'start sur');
    expect(screen.getByRole('option', { name: 'Start: Survival' })).toBeInTheDocument();

    // two synchronous Enter keydowns in the same tick before React flushes
    fireEvent.keyDown(search, { key: 'Enter' });
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(startCalls).toBe(1));

    // even re-opening search while the first start is still in flight must not send a second POST
    await user.type(search, 'start sur');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(startCalls).toBe(1);

    await act(async () => {
      resolveStart(json(200, { status: { ...offline, state: 'starting' }, warnings: [] }));
      await Promise.resolve();
    });
    expect(await screen.findByText('Starting “Survival”.')).toBeInTheDocument();
  });

  it('stops an empty server right away and confirms stop/restart when players are online', async () => {
    const api = setup();
    api.set('POST /api/servers/srv-3/stop', () => ({ body: { status: offline } }));
    api.set('POST /api/servers/srv-2/stop', () => ({ body: { status: offline } }));
    api.set('POST /api/servers/srv-2/restart', () => ({ body: { status: { ...offline, state: 'starting' }, warnings: [] } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Creative' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    // Skyblock has 0 players: stops without confirmation
    await user.type(search, 'stop sky{Enter}');
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-3/stop')).toHaveLength(1));
    expect(await screen.findByText('Stopping “Skyblock”.')).toBeInTheDocument();

    // Creative has 2 players online: asks for confirmation first
    await user.type(search, 'stop crea{Enter}');
    const stopDialog = await screen.findByRole('dialog', { name: 'Stop “Creative”?' });
    expect(stopDialog).toHaveTextContent('2 players online');
    expect(stopDialog).toHaveTextContent('Alex, Steve');
    expect(api.callsTo('POST /api/servers/srv-2/stop')).toHaveLength(0);

    await user.click(within(stopDialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-2/stop')).toHaveLength(0);

    // Restart Creative with players online and confirm
    await user.type(search, 'restart crea{Enter}');
    const restartDialog = await screen.findByRole('dialog', { name: 'Restart “Creative”?' });
    expect(restartDialog).toHaveTextContent('2 players online');
    await user.click(within(restartDialog).getByRole('button', { name: 'Restart' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-2/restart')).toHaveLength(1));
    expect(await screen.findByText('Restarting “Creative”.')).toBeInTheDocument();
  });

  it('starts a backup from search and offers restart confirmation on BACKUP_NEEDS_STOP', async () => {
    const api = setup();
    api.set('POST /api/servers/srv-1/backups', () => ({ status: 202, body: { backup: { id: 'b1' } } }));
    api.set('POST /api/servers/srv-2/backups', (call) => {
      const body = call.body as { restart?: boolean } | undefined;
      if (body?.restart !== true) {
        return { status: 409, body: { error: { code: 'BACKUP_NEEDS_STOP', message: 'Needs stop' } } };
      }
      return { status: 202, body: { backup: { id: 'b2' } } };
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'backup sur{Enter}');
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    expect(await screen.findByText('Backup started for “Survival”.')).toBeInTheDocument();

    await user.type(search, 'backup crea{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Restart the server for the backup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Stop, back up and start' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-2/backups')).toHaveLength(2));
    expect(api.callsTo('POST /api/servers/srv-2/backups')[1]?.body).toEqual({ restart: true });
    expect(await screen.findByText('Backup started for “Creative”.')).toBeInTheDocument();
  });

  it('runs navigation and general actions (console, new server, import world, theme toggle)', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'console sur{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/servers/srv-1/console'));

    await user.type(search, 'new server{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/new'));

    await user.type(search, 'import world{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/new/world'));

    await user.type(search, 'theme{Enter}');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(screen.getByRole('button', { name: 'Switch to the dark theme' })).toBeInTheDocument();
    expect(await screen.findByText('Switched to the light theme.')).toBeInTheDocument();
  });

  it('re-checks live state before running and never runs a stale action after a live update', async () => {
    const api = setup([
      survival,
      serverFixture({ id: 'srv-4', name: 'Other', status: offline }),
      creative,
    ]);
    api.set('POST /api/servers/srv-1/start', () => ({ body: { status: { ...offline, state: 'starting' }, warnings: [] } }));
    api.set('POST /api/servers/srv-4/start', () => ({ body: { status: { ...offline, state: 'starting' }, warnings: [] } }));
    api.set('POST /api/servers/srv-2/stop', () => ({ body: { status: offline } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'start');
    expect(search).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('option', { name: 'Start: Survival' })).toHaveAttribute('aria-selected', 'true');

    // Survival turns online while the list is open: Enter must neither start Survival nor silently start Other
    act(() => {
      FakeSocket.last.open();
      FakeSocket.last.receive({ type: 'server.status', serverId: 'srv-1', status: { ...offline, state: 'online' } });
    });
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Start: Survival' })).not.toBeInTheDocument());

    await user.keyboard('{Enter}');
    expect(api.callsTo('POST /api/servers/srv-1/start')).toHaveLength(0);
    expect(api.callsTo('POST /api/servers/srv-4/start')).toHaveLength(0);
    expect(await screen.findByText('The state of “Survival” changed before the action ran.')).toBeInTheDocument();

    // Confirmation dialog also re-checks live state before confirming
    await user.type(search, 'stop crea{Enter}');
    const dialog = await screen.findByRole('dialog', { name: 'Stop “Creative”?' });
    act(() => {
      FakeSocket.last.receive({ type: 'server.status', serverId: 'srv-2', status: offline });
    });
    await user.click(within(dialog).getByRole('button', { name: 'Stop' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.callsTo('POST /api/servers/srv-2/stop')).toHaveLength(0);
    expect(await screen.findByText('The state of “Creative” changed before the action ran.')).toBeInTheDocument();
  });

  it('shows the translated error notice when an action fails', async () => {
    const api = setup();
    api.set('POST /api/servers/srv-1/start', () => ({
      status: 422,
      body: { error: { code: 'EULA_NOT_ACCEPTED', message: 'EULA not accepted.' } },
    }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'start sur{Enter}');

    const alert = (await screen.findByText('Start: Survival failed')).closest('[role="alert"]') as HTMLElement;
    expect(alert).toHaveTextContent('The Minecraft EULA has not been accepted for this server yet.');
    await user.click(within(alert).getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Start: Survival failed')).not.toBeInTheDocument();
  });

  it('hides owner-only actions from an operator in the search UI', async () => {
    setup([survival], {
      'GET /api/auth/status': () => ({
        body: { authRequired: true, authenticated: true, credential: 'password', role: 'operator', name: 'Sam', servers: ['srv-1'] },
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'new');
    expect(screen.getByText('Nothing found')).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'import');
    expect(screen.getByText('Nothing found')).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'sur');
    expect(screen.getByRole('option', { name: 'Start: Survival' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Back up now: Survival' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Open console: Survival' })).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'backup');
    expect(screen.getByRole('option', { name: 'Back up now: Survival' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Backups and notifications/ })).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'theme');
    expect(screen.getByRole('option', { name: 'Switch to the light theme' })).toBeInTheDocument();
  });

  it('keeps the list open for touch taps when focus moves to the listbox on phones', async () => {
    const api = setup();
    api.set('POST /api/servers/srv-1/start', () => ({ body: { status: { ...offline, state: 'starting' }, warnings: [] } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    await user.click(screen.getByRole('button', { name: 'Open search' }));
    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'start sur');
    const listbox = screen.getByRole('listbox', { name: 'Search results' });
    const option = within(listbox).getByRole('option', { name: 'Start: Survival' });

    // simulate mobile tap where input blurs onto the listbox container before click fires
    fireEvent.blur(search, { relatedTarget: listbox });
    expect(screen.getByRole('listbox', { name: 'Search results' })).toBeInTheDocument();
    fireEvent.click(option);

    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/start')).toHaveLength(1));
    expect(await screen.findByText('Starting “Survival”.')).toBeInTheDocument();
  });

  it('never auto-highlights an action without a named server: stop + Enter sends nothing with several servers or with one', async () => {
    const api = setup([skyblock, creative]);
    api.set('POST /api/servers/srv-3/stop', () => ({ body: { status: offline } }));
    api.set('POST /api/servers/srv-2/stop', () => ({ body: { status: offline } }));
    const user = userEvent.setup();
    const { unmount } = render(<App />);
    await screen.findByRole('link', { name: 'Skyblock' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'stop');
    const listbox = screen.getByRole('listbox', { name: 'Search results' });
    expect(search).not.toHaveAttribute('aria-activedescendant');
    for (const option of within(listbox).getAllByRole('option')) {
      expect(option).toHaveAttribute('aria-selected', 'false');
    }

    await user.keyboard('{Enter}');
    expect(api.calls.some((call) => call.method === 'POST')).toBe(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('listbox', { name: 'Search results' })).toBeInTheDocument();
    unmount();

    // Even with a single online server (and 0 players), "stop" + Enter sends nothing
    const singleApi = setup([skyblock]);
    singleApi.set('POST /api/servers/srv-3/stop', () => ({ body: { status: offline } }));
    render(<App />);
    await screen.findByRole('link', { name: 'Skyblock' });

    const singleSearch = screen.getByRole('combobox', { name: 'Search' });
    await user.type(singleSearch, 'stop');
    expect(singleSearch).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{Enter}');
    expect(singleApi.calls.some((call) => call.method === 'POST')).toBe(false);
  });

  it('skips server actions without a named server on Enter: sto never stops a server, matching pages open instead', async () => {
    const api = setup([skyblock, creative]);
    api.set('POST /api/servers/srv-3/stop', () => ({ body: { status: offline } }));
    api.set('POST /api/servers/srv-3/backups', () => ({ status: 202, body: { backup: { id: 'b1' } } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Skyblock' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    // "sto" matches Stop actions but no page: nothing highlighted, Enter never stops a server
    await user.type(search, 'sto');
    expect(search).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{Enter}');
    expect(api.callsTo('POST /api/servers/srv-3/stop')).toHaveLength(0);
    expect(window.location.pathname).toBe('/');

    // "backup" matches Back up now actions above the page "Backups and notifications": highlights and opens the page
    await user.clear(search);
    await user.type(search, 'backup');
    const pageOption = within(screen.getByRole('listbox', { name: 'Search results' })).getByRole('option', {
      name: /Backups and notifications/,
    });
    expect(pageOption).toHaveAttribute('aria-selected', 'true');
    expect(search).toHaveAttribute('aria-activedescendant', pageOption.id);

    await user.keyboard('{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/system/backups'));
    expect(api.callsTo('POST /api/servers/srv-3/backups')).toHaveLength(0);
  });

  it('runs stop on Enter when both action and server are named, when chosen with ArrowDown, and opens the server on server name alone', async () => {
    const survivalOnline = serverFixture({
      id: 'srv-1',
      name: 'Survival',
      status: { ...offline, state: 'online', pid: 41, startedAt: Date.now() - 60_000, players: [] },
    });
    const api = setup([survivalOnline, skyblock]);
    api.set('POST /api/servers/srv-1/stop', () => ({ body: { status: offline } }));
    api.set('POST /api/servers/srv-3/stop', () => ({ body: { status: offline } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Survival' });

    const search = screen.getByRole('combobox', { name: 'Search' });

    // Server name alone + Enter opens the server and never stops it
    await user.type(search, 'sur');
    const serversGroup = within(screen.getByRole('listbox', { name: 'Search results' })).getByRole('group', {
      name: 'Servers',
    });
    const serverOption = within(serversGroup).getByRole('option');
    expect(serverOption).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/servers/srv-1'));
    expect(api.callsTo('POST /api/servers/srv-1/stop')).toHaveLength(0);

    // "stop sur" + Enter highlights and stops Survival
    await user.type(search, 'stop sur');
    const stopSurvival = within(screen.getByRole('listbox', { name: 'Search results' })).getByRole('option', {
      name: 'Stop: Survival',
    });
    expect(stopSurvival).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/stop')).toHaveLength(1));
    expect(await screen.findByText('Stopping “Survival”.')).toBeInTheDocument();

    // "stop", ArrowDown, Enter picks and runs the first remaining stop action (Skyblock)
    await user.type(search, 'stop');
    expect(search).not.toHaveAttribute('aria-activedescendant');
    await user.keyboard('{ArrowDown}');
    const stopSkyblock = within(screen.getByRole('listbox', { name: 'Search results' })).getByRole('option', {
      name: 'Stop: Skyblock',
    });
    expect(stopSkyblock).toHaveAttribute('aria-selected', 'true');
    expect(search).toHaveAttribute('aria-activedescendant', stopSkyblock.id);
    await user.keyboard('{Enter}');
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-3/stop')).toHaveLength(1));
    expect(await screen.findByText('Stopping “Skyblock”.')).toBeInTheDocument();
  });
});
