import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, systemFixture, type MockApi } from '../test/mockApi';

const satisfactoryServer = (overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  serverFixture({ game: 'satisfactory', name: 'Factory', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: JSON.stringify({ branch: 'public', reliablePort: 8888 }), status: offline, ...overrides });

const SETTINGS = { branch: 'public', reliablePort: 8888 };
const online = { ...offline, state: 'online' };
const ACCESS = 'GET /api/servers/srv-1/satisfactory/access';
const CHANGE = 'PUT /api/servers/srv-1/satisfactory/password';
const access = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ online: true, claimed: true, hasPassword: null, passwordKnown: null, ...overrides });
const openSettings = async (): Promise<ReturnType<typeof userEvent.setup>> => {
  window.history.replaceState(null, '', '/servers/srv-1/config');
  render(<App />);
  return userEvent.setup();
};
const passwordSection = async (): Promise<ReturnType<typeof within>> => within(await screen.findByRole('region', { name: 'Player password' }));

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('Satisfactory wizard', () => {
  it('creates the server with the chosen branch and warns about Windows', async () => {
    api = mockApi({
      ...baseRoutes(satisfactoryServer(), systemFixture({ platform: 'win32' })),
      'POST /api/servers': () => ({ status: 201, body: { server: satisfactoryServer({ installState: 'installing' }) } }),
      'GET /api/servers/srv-1/install-log': () => ({ body: { lines: [], totalLines: 0, truncated: false } }),
    });
    window.history.replaceState(null, '', '/new/satisfactory');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'New Satisfactory server' })).toBeInTheDocument();
    expect(await screen.findByText(/stopping ends the process at once/)).toBeInTheDocument();
    expect(screen.getByText('Not an official Satisfactory product. Not approved by or associated with Coffee Stain Studios or Coffee Stain Publishing.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Server name'), 'Factory');
    await user.selectOptions(screen.getByLabelText('Steam branch'), 'experimental');
    expect(screen.getByRole('button', { name: 'Create and install' })).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: 'I understand and want to try it' }));
    await user.click(screen.getByRole('button', { name: 'Create and install' }));
    expect(api.callsTo('POST /api/servers').map((call) => call.body)).toEqual([{ game: 'satisfactory', name: 'Factory', branch: 'experimental' }]);
  });
});

describe('Satisfactory server page', () => {
  it('shows its ports and tabs and installs a ficsit.app mod', async () => {
    let installed = false;
    api = mockApi({
      ...baseRoutes(satisfactoryServer()),
      'GET /api/servers/srv-1/ficsit/mods': () => ({ body: { mods: installed ? [{ reference: 'RefinedPower', name: 'Refined Power', version: '2026.3.28', dependency: false, requires: { SML: '^3.11.0' } }, { reference: 'SML', name: 'Satisfactory Mod Loader', version: '3.12.0', dependency: true, requires: {} }] : [], gameBuild: 491200 } }),
      'GET /api/servers/srv-1/ficsit/search': () => ({ body: { hits: [{ reference: 'RefinedPower', name: 'Refined Power', summary: 'Power buildings', logo: null, downloads: 1500000, installed }], total: 1, offset: 0, limit: 20 } }),
      'POST /api/servers/srv-1/ficsit/mods': () => {
        installed = true;
        return { status: 201, body: { installed: [{ reference: 'RefinedPower', name: 'Refined Power', version: '2026.3.28', dependency: false, requires: {} }, { reference: 'SML', name: 'Satisfactory Mod Loader', version: '3.12.0', dependency: true, requires: {} }] } };
      },
    });
    window.history.replaceState(null, '', '/servers/srv-1/ficsit');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Factory' })).toBeInTheDocument();
    expect(screen.getByText('Join localhost:7777')).toHaveAttribute('title', 'Port 7777 (TCP+UDP), 8888 (TCP)');
    const nav = screen.getByRole('navigation', { name: /sections/i });
    expect(within(nav).getAllByRole('link').map((link) => link.textContent)).toEqual(['Overview', 'Console', 'Players', 'Mods', 'World & backups', 'Settings']);
    expect(within(nav).getByRole('link', { name: 'Mods' })).toHaveAttribute('aria-current', 'page');

    expect(await screen.findByText('No mods installed yet.')).toBeInTheDocument();
    expect(screen.getByText('Game build 491200')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Install Refined Power' }));
    expect(await screen.findByText('Installed: Refined Power 2026.3.28, Satisfactory Mod Loader 3.12.0')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/ficsit/mods').map((call) => call.body)).toEqual([{ reference: 'RefinedPower' }]);
    const list = await screen.findByRole('list', { name: 'Installed mods' });
    expect(within(list).getByText('SML 3.12.0 · needed by other mods')).toBeInTheDocument();
  });

  it('says that the server must be online for its player password, and shows the stored one', async () => {
    api = mockApi(baseRoutes(satisfactoryServer({ gameSettings: JSON.stringify({ ...SETTINGS, password: 'pioneers' }) })));
    const user = await openSettings();
    const section = await passwordSection();
    expect(section.getByText('The server must be online to claim it or to change the player password.')).toBeInTheDocument();
    expect(section.queryByRole('textbox')).not.toBeInTheDocument();
    await user.click(section.getByRole('button', { name: 'Show' }));
    expect(section.getByText('pioneers')).toBeInTheDocument();
    expect(api.callsTo(ACCESS)).toHaveLength(0);
  });

  it('claims a server with a repeated admin password and says when only the player password failed', async () => {
    let claimed = false;
    api = mockApi({
      ...baseRoutes(satisfactoryServer({ status: online })),
      [ACCESS]: () => ({ body: claimed ? access({ hasPassword: false }) : access({ claimed: false, hasPassword: false }) }),
      'POST /api/servers/srv-1/satisfactory/claim': () => {
        claimed = true;
        return { body: { access: access({ hasPassword: null }), passwordError: { code: 'SATISFACTORY_REFUSED', message: 'x' } } };
      },
    });
    const user = await openSettings();
    const section = await passwordSection();
    const claim = await section.findByRole('button', { name: 'Claim the server' });
    await user.type(section.getByLabelText('New admin password'), 'long-enough');
    await user.type(section.getByLabelText('Repeat the admin password'), 'long-enoug');
    expect(section.getByText('The two admin passwords are not the same.')).toBeInTheDocument();
    expect(claim).toBeDisabled();
    await user.type(section.getByLabelText('Repeat the admin password'), 'h');
    await user.type(section.getByLabelText('Player password (optional)'), 'long-enough');
    expect(claim).toBeDisabled();
    await user.type(section.getByLabelText('Player password (optional)'), ' ');
    expect(section.getByText(/begins or ends with a space/)).toBeInTheDocument();
    await user.click(claim);
    expect(await section.findByText('The server is claimed, but setting the player password failed.')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/satisfactory/claim').map((call) => call.body)).toEqual([{ adminPassword: 'long-enough', password: 'long-enough ' }]);
    expect(await section.findByText('None: everyone who reaches the server can join')).toBeInTheDocument();
    expect(section.queryByRole('button', { name: 'Claim the server' })).not.toBeInTheDocument();
  });

  it('sets and removes the player password with the admin password', async () => {
    let answer: { status?: number; body: unknown } = { status: 422, body: { error: { code: 'SATISFACTORY_ADMIN_PASSWORD_WRONG', message: 'x' } } };
    api = mockApi({ ...baseRoutes(satisfactoryServer({ status: online })), [ACCESS]: () => ({ body: access({ hasPassword: false }) }), [CHANGE]: () => answer });
    const user = await openSettings();
    const section = await passwordSection();
    const set = await section.findByRole('button', { name: 'Set the player password' });
    expect(section.queryByRole('button', { name: 'Remove the player password' })).not.toBeInTheDocument();
    await user.type(section.getByLabelText('Admin password of the server'), 'the-admin');
    await user.click(section.getByLabelText('New player password'));
    await user.paste('x'.repeat(65));
    expect(section.getByText('At most 64 characters.')).toBeInTheDocument();
    expect(set).toBeDisabled();
    await user.clear(section.getByLabelText('New player password'));
    await user.type(section.getByLabelText('New player password'), 'pioneers');
    await user.click(set);
    expect(await section.findByText('The admin password is wrong.')).toBeInTheDocument();

    answer = { body: access({ hasPassword: true, passwordKnown: true }) };
    await user.click(set);
    expect(await section.findByText('The player password is set.')).toBeInTheDocument();
    // the admin password does not stay in the form
    expect(section.getByLabelText('Admin password of the server')).toHaveValue('');
    const remove = section.getByRole('button', { name: 'Remove the player password' });
    expect(remove).toBeDisabled();
    await user.type(section.getByLabelText('Admin password of the server'), 'the-admin');
    answer = { body: access({ hasPassword: false }) };
    await user.click(remove);
    expect(await section.findByText('The player password is removed.')).toBeInTheDocument();
    expect(api.callsTo(CHANGE).map((call) => call.body)).toEqual([
      { adminPassword: 'the-admin', password: 'pioneers' },
      { adminPassword: 'the-admin', password: 'pioneers' },
      { adminPassword: 'the-admin', password: null },
    ]);
  });

  it('asks for a password that was set in the game', async () => {
    api = mockApi({
      ...baseRoutes(satisfactoryServer({ status: online, gameSettings: JSON.stringify({ ...SETTINGS, password: 'outdated' }) })),
      [ACCESS]: () => ({ body: access({ hasPassword: true, passwordKnown: false }) }),
      'POST /api/servers/srv-1/satisfactory/password/check': () => ({ body: access({ hasPassword: true, passwordKnown: true }) }),
    });
    const user = await openSettings();
    const section = await passwordSection();
    expect(await section.findByText('WorldFoundry does not know the player password that is set')).toBeInTheDocument();
    expect(section.queryByText('Stored in WorldFoundry')).not.toBeInTheDocument();
    await user.type(section.getByLabelText('Current player password'), 'pioneers');
    await user.click(section.getByRole('button', { name: 'Check and store' }));
    expect(await section.findByText(/The password is right/)).toBeInTheDocument();
    expect(section.queryByLabelText('Current player password')).not.toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/satisfactory/password/check').map((call) => call.body)).toEqual([{ password: 'pioneers' }]);
  });

  it('offers another try when the game does not answer', async () => {
    let answers = false;
    api = mockApi({
      ...baseRoutes(satisfactoryServer({ status: online })),
      [ACCESS]: () => (answers ? { body: access({ hasPassword: false }) } : { status: 504, body: { error: { code: 'SATISFACTORY_STATE_UNKNOWN', message: 'x' } } }),
    });
    const user = await openSettings();
    const section = await passwordSection();
    expect(await section.findByText(/its state is not known/)).toBeInTheDocument();
    answers = true;
    await user.click(section.getByRole('button', { name: 'Try again' }));
    expect(await section.findByRole('button', { name: 'Set the player password' })).toBeInTheDocument();
  });

  it('drops an old error when the server stops or starts, and still offers another try after a failed change', async () => {
    const noAnswer = { status: 504, body: { error: { code: 'SATISFACTORY_STATE_UNKNOWN', message: 'x' } } };
    let answers = true;
    let finish: () => void = () => undefined;
    api = mockApi({
      ...baseRoutes(satisfactoryServer({ status: online })),
      [ACCESS]: () => (answers ? { body: access({ hasPassword: false }) } : noAnswer),
      [CHANGE]: () => ({ status: 422, body: { error: { code: 'SATISFACTORY_ADMIN_PASSWORD_WRONG', message: 'x' } } }),
    });
    const user = await openSettings();
    const section = await passwordSection();
    const change = async (): Promise<void> => {
      await user.type(await section.findByLabelText('Admin password of the server'), 'the-admin');
      await user.type(section.getByLabelText('New player password'), 'pioneers');
      await user.click(section.getByRole('button', { name: 'Set the player password' }));
    };
    const events = FakeSocket.instances.find((socket) => socket.url.endsWith('/api/events'));
    const status = (next: unknown): void => act(() => events?.receive({ type: 'server.status', serverId: 'srv-1', status: next }));

    await change();
    expect(await section.findByText('The admin password is wrong.')).toBeInTheDocument();
    status(offline);
    expect(await section.findByText(/must be online to claim it/)).toBeInTheDocument();
    expect(section.queryByText('The admin password is wrong.')).not.toBeInTheDocument();

    // the change fails only after the server has started anew, and nothing about it is known by then
    status(online);
    api.set(CHANGE, () => {
      const body = new ReadableStream({
        start: (controller) => {
          finish = () => {
            controller.enqueue(new TextEncoder().encode(JSON.stringify({ error: { code: 'SATISFACTORY_NO_ANSWER', message: 'x' } })));
            controller.close();
          };
        },
      });
      return new Response(body, { status: 504 });
    });
    await change();
    status(offline);
    answers = false;
    status(online);
    expect(await section.findByText(/its state is not known/)).toBeInTheDocument();
    finish();
    expect(await section.findByText(/A change may have been made anyway/)).toBeInTheDocument();
    answers = true;
    await user.click(await section.findByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(section.getByRole('button', { name: 'Set the player password' })).toBeInTheDocument());
  });

  it('explains how to claim the server', async () => {
    mockApi(baseRoutes(satisfactoryServer()));
    window.history.replaceState(null, '', '/servers/srv-1/config');
    render(<App />);
    expect(await screen.findByText(/Server Manager, add server/)).toBeInTheDocument();
  });
});
