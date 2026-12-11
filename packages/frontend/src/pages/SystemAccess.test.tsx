import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { en } from '../i18n';

const DISCLAIMER = en.common.disclaimer;
import { passwordStrength } from '../lib/password';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, networkFixture, serverFixture, type MockApi } from '../test/mockApi';

let api: MockApi;

function setup(options: { auth?: { authRequired: boolean; credential: string; authenticated?: boolean }; network?: Record<string, unknown> } = {}): void {
  const auth = options.auth ?? { authRequired: true, credential: 'token' };
  api = mockApi({
    ...baseRoutes(serverFixture()),
    'GET /api/auth/status': () => ({ body: { authRequired: auth.authRequired, authenticated: auth.authenticated ?? true, credential: auth.credential } }),
    'GET /api/system/network': () => ({ body: networkFixture(options.network) }),
    'POST /api/auth/password': () => ({ body: { authRequired: true, authenticated: true, credential: 'password' } }),
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/system');
});
afterEach(() => vi.unstubAllGlobals());

describe('disclaimer', () => {
  it('is on the login page', async () => {
    setup({ auth: { authRequired: true, credential: 'token', authenticated: false } });
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Sign-in required' })).toBeInTheDocument();
    expect(screen.getByText(DISCLAIMER)).toBeInTheDocument();
  });

  it('is on the pages of the app (sidebar on desktop, footer on phones)', async () => {
    setup();
    window.history.replaceState(null, '', '/');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.getAllByText(DISCLAIMER).length).toBeGreaterThanOrEqual(1);
    // the general disclaimer names every rights holder family
    for (const owner of ['Mojang', 'Microsoft', 'The Indie Stone', 'Coffee Stain', 'Studio Wildcard', 'Snail Games', 'Valve']) expect(DISCLAIMER).toContain(owner);
    expect(DISCLAIMER).toContain('not an official product');
  });

  it('asks for the password once one was set', async () => {
    setup({ auth: { authRequired: true, credential: 'password', authenticated: false } });
    render(<App />);
    expect(await screen.findByLabelText('Password')).toBeInTheDocument();
    expect(screen.getByText(/worldfoundry reset-password/)).toBeInTheDocument();
  });
});

describe('password strength hint', () => {
  it('grades length and variety', () => {
    expect(passwordStrength('kurz')).toMatchObject({ level: 0, label: 'Too short' });
    expect(passwordStrength('aaaaaaaaaaaa').level).toBe(1);
    expect(passwordStrength('abcdefghijkl').level).toBe(1);
    expect(passwordStrength('Abcdefg123').level).toBe(2);
    expect(passwordStrength('Correct-Horse-Battery9')).toMatchObject({ level: 3, label: 'Strong' });
  });
});

describe('guest access', () => {
  it('sets a guest password and turns guest access off again', async () => {
    setup();
    api.set('PUT /api/auth/guest', (call) => ({ body: { enabled: (call.body as { password: string | null }).password !== null, available: true } }));
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('Guest access is off.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Guest password'), 'friends-pass-1');
    await user.click(screen.getByRole('button', { name: 'Set guest password' }));
    expect(await screen.findByText('Guest access is on.')).toBeInTheDocument();
    expect(api.callsTo('PUT /api/auth/guest')[0]?.body).toEqual({ password: 'friends-pass-1' });
    await user.click(screen.getByRole('button', { name: 'Turn guest access off' }));
    expect(await screen.findByText('Guest access is off.')).toBeInTheDocument();
    expect(api.callsTo('PUT /api/auth/guest')[1]?.body).toEqual({ password: null });
  });

  it('shows guests only their servers with start, stop and restart', async () => {
    const guestServer = (state: string) => ({ id: 'srv-1', name: 'Survival', game: 'minecraft', gameName: 'Minecraft: Java Edition', port: 25565, installed: true, state, players: 2, startedAt: 1 });
    let state = 'offline';
    api = mockApi({
      'GET /api/auth/status': () => ({ body: { authRequired: true, authenticated: true, credential: 'password', role: 'guest' } }),
      'GET /api/guest/servers': () => ({ body: { servers: [guestServer(state)] } }),
      'POST /api/servers/srv-1/start': () => {
        state = 'online';
        return { body: { status: {}, warnings: [] } };
      },
    });
    window.history.replaceState(null, '', '/');
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Survival' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'System' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/start')).toHaveLength(1));
    expect(await screen.findByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.getByText(/2 players/)).toBeInTheDocument();
  });
});

describe('password section', () => {
  it('signs out every device and then asks this browser to sign in again', async () => {
    setup();
    api.set('POST /api/auth/logout-all', () => ({ body: { authenticated: false } }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Sign out on all devices' }));
    await waitFor(() => expect(api.callsTo('POST /api/auth/logout-all')).toHaveLength(1));
    expect(await screen.findByRole('heading', { name: 'Sign-in required' })).toBeInTheDocument();
  });

  it('changes the password with the current one and keeps the session', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Password' })).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Change password' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Current password'), 'altes-token-1');
    await user.type(screen.getByLabelText('New password'), 'kurz');
    expect(screen.getByText('At least 10 characters.')).toBeInTheDocument();
    await user.clear(screen.getByLabelText('New password'));
    await user.type(screen.getByLabelText('New password'), 'Correct-Horse-Battery9');
    expect(screen.getByText(/Strong\./)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Repeat new password'), 'Correct-Horse-Battery');
    expect(screen.getByText('The two entries do not match.')).toBeInTheDocument();
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Repeat new password'), '9');
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(api.callsTo('POST /api/auth/password')).toHaveLength(1));
    expect(api.callsTo('POST /api/auth/password')[0]?.body).toEqual({ currentPassword: 'altes-token-1', newPassword: 'Correct-Horse-Battery9' });
    expect(await screen.findByText('The password has been changed')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toHaveValue('');
  });

  it('shows the reason for a wrong current password', async () => {
    setup();
    api.set('POST /api/auth/password', () => ({ status: 403, body: { error: { code: 'CURRENT_PASSWORD_WRONG', message: 'The current password is wrong.' } } }));
    const user = userEvent.setup();
    render(<App />);
    await user.type(await screen.findByLabelText('Current password'), 'wrong-wrong');
    await user.type(screen.getByLabelText('New password'), 'Correct-Horse-Battery9');
    await user.type(screen.getByLabelText('Repeat new password'), 'Correct-Horse-Battery9');
    await user.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('The current password is wrong.')).toBeInTheDocument();
    expect(screen.queryByText('The password has been changed')).not.toBeInTheDocument();
  });

  it('warns about open access and sets a first password without a current one', async () => {
    setup({ auth: { authRequired: false, credential: 'none' } });
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('No password is set')).toBeInTheDocument();
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('New password'), 'Correct-Horse-Battery9');
    await user.type(screen.getByLabelText('Repeat new password'), 'Correct-Horse-Battery9');
    await user.click(screen.getByRole('button', { name: 'Set password' }));
    await waitFor(() => expect(api.callsTo('POST /api/auth/password')[0]?.body).toEqual({ newPassword: 'Correct-Horse-Battery9' }));
  });
});

describe('network section', () => {
  it('lists the addresses, tucks virtual adapters away and explains the router tip', async () => {
    setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Network & access' })).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'http://192.168.178.20:3000' })).toHaveAttribute('href', 'http://192.168.178.20:3000');
    expect(screen.getByRole('link', { name: 'http://MCPC:3000' })).toBeInTheDocument();
    const virtual = screen.getByText(/VPN \/ virtual adapters \(1\)/);
    expect(virtual.closest('details')).not.toBeNull();
    expect(within(virtual.closest('details') as HTMLElement).getByText('http://172.28.16.1:3000')).toBeInTheDocument();
    expect(screen.getByText(/Always assign the same IPv4 address/)).toBeInTheDocument();
  });

  it('offers the local addresses and saves; values equal to the config file defaults are sent as "not set"', async () => {
    setup();
    api.set('PUT /api/system/network', (call) => {
      const body = call.body as Record<string, unknown>;
      return {
        body: networkFixture({
          settings: { bindHost: body['bindHost'], port: body['port'], allowedHosts: body['allowedHosts'], publicAddress: body['publicAddress'] },
          restartRequired: true,
          pending: { host: '192.168.178.20', port: 3100, allowedHosts: ['minecraft.fritz.box'], urls: ['http://192.168.178.20:3100'] },
        }),
      };
    });
    const user = userEvent.setup();
    render(<App />);
    const select = await screen.findByLabelText('Listen on');
    expect(within(select).getByRole('option', { name: '192.168.178.20 (Ethernet)' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: 'This computer only (127.0.0.1)' })).toBeInTheDocument();
    expect(within(select).getByRole('option', { name: /172\.28\.16\.1.*VPN\/virtual/ })).toBeInTheDocument();
    const save = screen.getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    await user.selectOptions(select, '192.168.178.20');
    await user.clear(screen.getByLabelText('Web port'));
    await user.type(screen.getByLabelText('Web port'), '3100');
    await user.type(screen.getByLabelText('Other allowed host names'), 'minecraft.fritz.box');
    await user.click(save);
    await waitFor(() => expect(api.callsTo('PUT /api/system/network')).toHaveLength(1));
    expect(api.callsTo('PUT /api/system/network')[0]?.body).toEqual({ bindHost: '192.168.178.20', port: 3100, allowedHosts: ['minecraft.fritz.box'], publicAddress: null });
    expect(await screen.findByText(/Saved\. A restart applies/)).toBeInTheDocument();
    expect(screen.getByText(/must allow the new port 3100/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restart now' })).toBeInTheDocument();
  });

  it('shows server-side validation errors', async () => {
    setup();
    api.set('PUT /api/system/network', () => ({ status: 422, body: { error: { code: 'NETWORK_PORT_IN_USE', message: 'The port 3555 is already in use on this computer. Please choose a free port.' } } }));
    const user = userEvent.setup();
    render(<App />);
    await user.clear(await screen.findByLabelText('Web port'));
    await user.type(screen.getByLabelText('Web port'), '3555');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/already in use/)).toBeInTheDocument();
  });

  it('shows the fallback warning from the start', async () => {
    setup({ network: { warnings: ['The address 10.9.9.9 does not exist on this computer.'] } });
    render(<App />);
    expect(await screen.findByText(/10\.9\.9\.9 does not exist on this computer/)).toBeInTheDocument();
  });

  it('restarts only after the confirmation, which names the stopped servers and the new address', async () => {
    setup({ network: { restartRequired: true, pending: { host: '0.0.0.0', port: 3100, allowedHosts: [], urls: ['http://192.168.178.20:3100'] } } });
    api.set('POST /api/system/restart', () => ({ status: 202, body: { restarting: true, urls: ['http://192.168.178.20:3100'], automatic: true, note: 'Der Dienst startet neu.' } }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Restart now' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/All running Minecraft servers will be stopped/)).toBeInTheDocument();
    expect(within(dialog).getByText('http://192.168.178.20:3100')).toBeInTheDocument();
    expect(api.callsTo('POST /api/system/restart')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Restart now' }));
    await waitFor(() => expect(api.callsTo('POST /api/system/restart')).toHaveLength(1));
    expect(api.callsTo('POST /api/system/restart')[0]?.body).toEqual({ confirm: true });
    expect(await screen.findByText('WorldFoundry is restarting …')).toBeInTheDocument();
  });

  it('tells a manual installation to start the program again by hand', async () => {
    const note = 'This installation runs without a service: WorldFoundry exits and must be started again by hand afterwards.';
    setup({ network: { restartRequired: true, restart: { automatic: false, note } } });
    api.set('POST /api/system/restart', () => ({ status: 202, body: { restarting: true, urls: ['http://192.168.178.20:3000'], automatic: false, note } }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Restart now' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Restart now' }));
    expect(await screen.findByText('Please restart WorldFoundry by hand now')).toBeInTheDocument();
  });
});

describe('notifications section', () => {
  it('saves a webhook with its format and events, then sends a test message', async () => {
    setup();
    api.set('PUT /api/system/notifications', (call) => ({ body: { settings: { url: 'https://ntfy.sh/castle', format: 'ntfy', events: { crash: true, crashGaveUp: true, backupFailed: true, backupCopyFailed: true, diskLow: true, loginBlocked: true, update: false, modUpdates: true }, ...(call.body as object) } } }));
    api.set('POST /api/system/notifications/test', () => ({ body: { sent: true } }));
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Notifications' })).toBeInTheDocument();
    await screen.findByLabelText('Webhook address');
    const test = screen.getByRole('button', { name: 'Send a test message' });
    expect(test).toBeDisabled();
    await user.type(screen.getByLabelText('Webhook address'), 'https://ntfy.sh/castle');
    await user.selectOptions(screen.getByLabelText('Format'), 'ntfy');
    await user.click(screen.getByRole('switch', { name: 'A new WorldFoundry version, or a failed update' }));
    await user.click(screen.getByRole('button', { name: 'Save notifications' }));
    await waitFor(() => expect(api.callsTo('PUT /api/system/notifications')).toHaveLength(1));
    expect(api.callsTo('PUT /api/system/notifications')[0]?.body).toEqual({ url: 'https://ntfy.sh/castle', format: 'ntfy', events: { crash: true, crashGaveUp: true, backupFailed: true, backupCopyFailed: true, diskLow: true, loginBlocked: true, update: false, modUpdates: true } });
    await user.click(screen.getByRole('button', { name: 'Send a test message' }));
    expect(await screen.findByText('The test message was sent.')).toBeInTheDocument();
  });
});

describe('two-step login', () => {
  it('asks for the code after a right password and sends both', async () => {
    setup({ auth: { authRequired: true, credential: 'password', authenticated: false } });
    let attempt = 0;
    api.set('POST /api/auth/login', (call) => {
      attempt += 1;
      const body = call.body as { code?: string };
      if (body.code === undefined) return { status: 401, body: { error: { code: 'TOTP_REQUIRED', message: 'code' } } };
      if (body.code === '111111') return { status: 401, body: { error: { code: 'TOTP_INVALID', message: 'wrong' } } };
      return { body: { authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null } };
    });
    const user = userEvent.setup();
    render(<App />);
    await user.type(await screen.findByLabelText('Password'), 'owner-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    const code = await screen.findByLabelText('Code of the authenticator app');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.type(code, '111111');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText(/The code is wrong or was already used/)).toBeInTheDocument();
    // the password stays, only the code is asked again
    expect(screen.getByLabelText('Password')).toHaveValue('owner-password');
    await user.type(screen.getByLabelText('Code of the authenticator app'), '123456');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(attempt).toBe(3));
    expect(api.callsTo('POST /api/auth/login')[2]?.body).toEqual({ token: 'owner-password', code: '123456' });
  });

  it('is set up under System with the password, the key and a code', async () => {
    setup();
    let enabled = false;
    api.set('GET /api/auth/totp', () => ({ body: { enabled, available: true } }));
    api.set('POST /api/auth/totp/setup', () => ({ body: { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', uri: 'otpauth://totp/WorldFoundry%3Aowner?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' } }));
    api.set('POST /api/auth/totp/enable', () => {
      enabled = true;
      return { body: { enabled: true, available: true } };
    });
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Two-step login' })).closest('section') as HTMLElement;
    await user.click(await within(section).findByRole('button', { name: 'Set up two-step login' }));
    await user.type(within(section).getByLabelText('Current password'), 'machine-token');
    await user.click(within(section).getByRole('button', { name: 'Continue' }));
    expect(await within(section).findByText('JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP')).toBeInTheDocument();
    expect(within(section).getByRole('link', { name: 'Open in the authenticator app' })).toHaveAttribute('href', expect.stringContaining('otpauth://totp/'));
    await user.type(within(section).getByLabelText('Code'), '123456');
    await user.click(within(section).getByRole('button', { name: 'Switch on' }));
    expect(await within(section).findByText(/From now on the sign-in asks for a code/)).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/totp/setup')[0]?.body).toEqual({ currentPassword: 'machine-token' });
    expect(api.callsTo('POST /api/auth/totp/enable')[0]?.body).toEqual({ code: '123456' });
    expect(within(section).getByRole('button', { name: 'Switch off' })).toBeDisabled();
  });
});

describe('signed-in browsers', () => {
  it('lists who is signed in where, and signs out another browser', async () => {
    setup();
    let sessions = [
      { id: 'a'.repeat(64), kind: 'owner', role: 'owner', name: null, createdAt: Date.UTC(2026, 11, 1), lastSeenAt: Date.UTC(2026, 11, 11), userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', ip: '192.168.178.20', current: true },
      { id: 'b'.repeat(64), kind: 'member', role: 'operator', name: 'Ann', createdAt: Date.UTC(2026, 11, 2), lastSeenAt: Date.UTC(2026, 11, 10), userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36', ip: '203.0.113.9', current: false },
    ];
    api.set('GET /api/auth/sessions', () => ({ body: { sessions } }));
    api.set('DELETE /api/auth/sessions', (call) => {
      sessions = sessions.filter((entry) => !call.url.endsWith(entry.id));
      return new Response(null, { status: 204 });
    });
    const user = userEvent.setup();
    render(<App />);
    const list = await screen.findByRole('list', { name: 'Signed-in browsers' });
    expect(within(list).getByText('Firefox · Linux · from 192.168.178.20')).toBeInTheDocument();
    expect(within(list).getByText('Chrome · Android · from 203.0.113.9')).toBeInTheDocument();
    expect(within(list).getByText('Ann (Operator)')).toBeInTheDocument();
    expect(within(list).getByText('This browser')).toBeInTheDocument();
    // only other browsers have the button
    expect(within(list).getAllByRole('button', { name: 'Sign out' })).toHaveLength(1);
    await user.click(within(list).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText('The browser was signed out.')).toBeInTheDocument();
    expect(api.callsTo('DELETE /api/auth/sessions')[0]?.url).toBe(`/api/auth/sessions/${'b'.repeat(64)}`);
    expect(within(list).queryByText('Ann (Operator)')).toBeNull();
  });
});
