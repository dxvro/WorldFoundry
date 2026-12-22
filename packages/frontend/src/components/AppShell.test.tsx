import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture } from '../test/mockApi';

const GB = 1024 ** 3;
const survival = serverFixture({ id: 'srv-1', name: 'Survival' });
const creative = serverFixture({ id: 'srv-2', name: 'Creative', status: { ...offline, state: 'crashed', exitCode: 1 } });

function setup(routes: Record<string, Parameters<typeof mockApi>[0][string]> = {}): ReturnType<typeof mockApi> {
  return mockApi({
    ...baseRoutes(survival),
    'GET /api/servers': () => ({ body: { servers: [survival, creative] } }),
    'GET /api/system/disk': () => ({ body: { totalBytes: 100 * GB, freeBytes: 40 * GB, backups: [{ serverId: 'srv-1', bytes: 30 * GB, count: 2 }] } }),
    ...routes,
  });
}

describe('AppShell', () => {
  beforeEach(() => {
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists the servers under a collapsible entry and counts the ones that need attention', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(await within(nav).findByRole('link', { name: 'Creative' })).toBeInTheDocument();
    const toggle = within(nav).getByRole('button', { name: /Servers/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(toggle).getByText('1 server needs attention')).toBeInTheDocument();

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(nav).queryByRole('link', { name: 'Creative' })).not.toBeInTheDocument();
  });

  it('keeps the pages above the list of servers and says the state of each server in words', async () => {
    setup();
    render(<App />);
    const nav = await screen.findByRole('navigation', { name: 'Main navigation' });
    const creative = await within(nav).findByRole('link', { name: 'Creative' });
    expect(creative).toHaveAccessibleDescription('Creative: Crashed');
    const system = within(nav).getByRole('link', { name: 'System' });
    expect(system.compareDocumentPosition(creative) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('marks the edges of the sidebar behind which it goes on', async () => {
    const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(900);
    const client = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(300);
    try {
      setup();
      render(<App />);
      const box = (await screen.findByRole('navigation', { name: 'Main navigation' })).parentElement as HTMLElement;
      await waitFor(() => expect(box).toHaveAttribute('data-below', 'true'));
      expect(box).toHaveAttribute('data-above', 'false');
      box.scrollTop = 600;
      act(() => void box.dispatchEvent(new Event('scroll')));
      expect(box).toHaveAttribute('data-below', 'false');
      expect(box).toHaveAttribute('data-above', 'true');
    } finally {
      height.mockRestore();
      client.mockRestore();
    }
  });

  it('keeps the legal note in the sidebar, with the full text one click away', async () => {
    setup();
    render(<App />);
    const summary = (await screen.findByText('Not an official product of any game publisher')).closest('summary');
    expect(summary?.parentElement?.tagName).toBe('DETAILS');
    expect(summary?.parentElement).toHaveTextContent(/independent open-source project/);
  });

  it('hides the sidebar with the menu button and remembers it', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('navigation', { name: 'Main navigation' });
    const menu = screen.getByRole('button', { name: 'Show or hide the menu' });
    expect(menu).toHaveAttribute('aria-expanded', 'true');

    await user.click(menu);
    expect(menu).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('navigation', { name: 'Main navigation' })).not.toBeInTheDocument();
    expect(window.localStorage.getItem('worldfoundry.sidebar.collapsed')).toBe('1');
    // the disclaimer moves to the foot of the page
    expect(screen.getByText(/independent open-source project/)).toBeInTheDocument();
  });

  it('finds a server in the search and opens it', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Creative' });
    const search = screen.getByRole('combobox', { name: 'Search' });
    await user.type(search, 'crea');
    const listbox = screen.getByRole('listbox', { name: 'Search results' });
    const options = within(listbox).getAllByRole('option');
    expect(options[0]?.textContent).toBe('CreativeMinecraft: Java Edition');
    expect(options.slice(1).map((option) => option.textContent)).toEqual([
      'Start: Creative',
      'Back up now: Creative',
      'Open console: Creative',
      'New server',
    ]);

    await user.keyboard('{Enter}');
    await waitFor(() => expect(window.location.pathname).toBe('/servers/srv-2'));
    expect(search).toHaveValue('');
  });

  it('says so when the search finds nothing', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Creative' });
    await user.type(screen.getByRole('combobox', { name: 'Search' }), 'zzz');
    expect(screen.getByText('Nothing found')).toBeInTheDocument();
  });

  it('switches to the light theme and keeps the choice', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Switch to the light theme' }));
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(window.localStorage.getItem('worldfoundry.theme')).toBe('light');
    expect(screen.getByRole('button', { name: 'Switch to the dark theme' })).toBeInTheDocument();
  });

  it('lists what needs attention behind the bell', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Notifications (1)' }));
    await user.click(screen.getByRole('link', { name: 'Creative crashed' }));
    await waitFor(() => expect(window.location.pathname).toBe('/servers/srv-2'));
  });

  it('shows the free disk space and where it can be freed', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('40 GB of 100 GB')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Disk space used' })).toHaveAttribute('aria-valuenow', '60');

    await user.click(screen.getByRole('button', { name: 'Free up space' }));
    const dialog = screen.getByRole('dialog', { name: 'Free up space' });
    const link = within(dialog).getByRole('link', { name: /Survival/ });
    expect(link).toHaveTextContent('2 backups');
    expect(link).toHaveTextContent('30 GB');
    expect(link).toHaveAttribute('href', '/servers/srv-1/backups');
  });

  it('leaves the disk block out when the host cannot tell the size', async () => {
    setup({ 'GET /api/system/disk': () => ({ body: { totalBytes: null, freeBytes: null, backups: [] } }) });
    render(<App />);
    await screen.findByRole('link', { name: 'Creative' });
    expect(screen.queryByText('Space left')).not.toBeInTheDocument();
  });

  it('focuses and opens global search on Ctrl+K / Cmd+K with preventDefault, and stays quiet while a modal dialog is open', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('link', { name: 'Creative' });

    const search = screen.getByRole('combobox', { name: 'Search' });
    const searchWrap = search.closest('div')?.parentElement;
    expect(search).toHaveAttribute('aria-keyshortcuts', 'Control+K Meta+K');
    // visible shortcut hint on desktop
    expect(screen.getByText(/Ctrl\+K|⌘K/)).toBeInTheDocument();
    // hidden on narrow screens until opened
    expect(searchWrap?.className).toMatch(/\bhidden\b/);

    // Ctrl+K prevents browser default, opens the mobile search container, and focuses the input
    const ctrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(ctrlK);
    });
    expect(ctrlK.defaultPrevented).toBe(true);
    await waitFor(() => expect(search).toHaveFocus());
    expect(searchWrap?.className).not.toMatch(/\bhidden\b/);

    // blur and verify Cmd+K works as well
    act(() => {
      search.blur();
    });
    expect(search).not.toHaveFocus();
    const metaK = new KeyboardEvent('keydown', { key: 'K', metaKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(metaK);
    });
    expect(metaK.defaultPrevented).toBe(true);
    await waitFor(() => expect(search).toHaveFocus());

    // while a modal dialog is open, Ctrl+K must not hijack the key or focus search
    await user.click(await screen.findByRole('button', { name: 'Free up space' }));
    expect(screen.getByRole('dialog', { name: 'Free up space' })).toBeInTheDocument();
    const whileModal = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
    act(() => {
      document.dispatchEvent(whileModal);
    });
    expect(whileModal.defaultPrevented).toBe(false);
    expect(search).not.toHaveFocus();
  });

  it('keeps the notification bell visible on phones and uses a viewport-fitting popover', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    const bell = await screen.findByRole('button', { name: 'Notifications (1)' });
    expect(bell.parentElement?.className).not.toContain('hidden');

    await user.click(bell);
    const panelId = bell.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    const popover = panelId === null ? null : document.getElementById(panelId);
    expect(popover).not.toBeNull();
    expect(popover?.className).toContain('inset-x-3');
  });
});

describe('Overview cards', () => {
  beforeEach(() => {
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
  });
  afterEach(() => vi.unstubAllGlobals());

  const names = (): string[] => within(screen.getByRole('list', { name: 'Servers' })).getAllByTestId('server-card').map((card) => within(card).getAllByRole('link')[0]?.textContent ?? '');

  it('sums up the servers, sorts them and filters by state', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole('list', { name: 'Servers' });
    expect(screen.getByText('Servers', { selector: 'dt' }).nextElementSibling).toHaveTextContent('2');
    expect(screen.getByText('Showing 2 of 2 servers')).toBeInTheDocument();
    expect(names()).toHaveLength(2);

    await user.selectOptions(screen.getByLabelText('Sort by'), 'name');
    expect(names()[0]).toContain('Creative');

    const filters = screen.getByRole('group', { name: 'Filter servers' });
    await user.click(within(filters).getByRole('button', { name: /^Running/ }));
    expect(within(filters).getByRole('button', { name: /^Running/ })).toHaveAttribute('aria-pressed', 'true');
    const running = screen.queryAllByTestId('server-card').length;
    await user.click(within(filters).getByRole('button', { name: /^Stopped/ }));
    expect(running + screen.queryAllByTestId('server-card').length).toBe(2);
  });

  it('shows the preferred joinHost and copies it without navigating', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const prev = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    try {
      setup({ 'GET /api/health': () => ({ body: { status: 'ok', database: 'ok', lanUrls: ['http://192.168.1.5:3000'], joinHost: 'mc.example.com' } }) });
      const user = userEvent.setup();
      // userEvent.setup() puts its own clipboard in place
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
      render(<App />);
      const list = await screen.findByRole('list', { name: 'Servers' });
      const card = within(list).getAllByTestId('server-card')[0] as HTMLElement;
      expect(await within(card).findByText('mc.example.com:25565')).toBeInTheDocument();
      await user.click(within(card).getByRole('button', { name: 'Copy address mc.example.com:25565' }));
      expect(writeText).toHaveBeenCalledWith('mc.example.com:25565');
      expect(window.location.pathname).toBe('/');
    } finally {
      if (prev === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
      else Object.defineProperty(navigator, 'clipboard', prev);
    }
  });
});
