import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { inviteAddresses } from '../components/InviteSettings';
import type { NetworkState, TailscaleState } from '../lib/types';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, networkFixture, serverFixture, tailscaleFixture, type MockApi } from '../test/mockApi';

const TOKEN = 'A'.repeat(43);
const ownerStatus = { authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null };
const invite = { id: 'i-1', name: 'Alex', role: 'operator', servers: null, createdAt: 1, expiresAt: 1_900_000_000_000 };
let api: MockApi;

function setup(tailscale: Record<string, unknown> = {}, path = '/system/friends'): void {
  const open: unknown[] = [];
  api = mockApi({
    ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
    'GET /api/auth/status': () => ({ body: ownerStatus }),
    'GET /api/system/tailscale': () => ({ body: tailscaleFixture(tailscale) }),
    'GET /api/auth/invites': () => ({ body: open }),
    'POST /api/auth/invites': () => {
      open.push(invite);
      return { status: 201, body: { invite, token: TOKEN } };
    },
    'DELETE /api/auth/invites/i-1': () => {
      open.length = 0;
      return new Response(null, { status: 204 });
    },
  });
  window.history.replaceState(null, '', path);
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

const section = async (name: string): Promise<HTMLElement> => (await screen.findByRole('heading', { name, level: 2 })).closest('section') as HTMLElement;

describe('inviting a friend', () => {
  it('makes a link for the chosen connection and takes it back', async () => {
    setup({ status: 'running', urls: ['http://foundry.tail1.ts.net:3000', 'http://100.1.2.3:3000'] });
    const user = userEvent.setup();
    render(<App />);
    const part = await section('Invite a friend');
    expect(await within(part).findByText('No open invitations.')).toBeInTheDocument();
    await user.click(within(part).getByRole('button', { name: 'Invite a friend' }));
    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText('Name'), 'Alex');
    await user.selectOptions(within(dialog).getByLabelText('The link works for'), '7 days');
    await user.click(within(dialog).getByLabelText('Only these servers:'));
    expect(within(dialog).getByRole('button', { name: 'Make link' })).toBeDisabled();
    await user.click(within(dialog).getByRole('checkbox', { name: 'Survival' }));
    await user.click(within(dialog).getByRole('button', { name: 'Make link' }));

    const link = await within(part).findByLabelText('Invitation link');
    expect(api.callsTo('POST /api/auth/invites').map((call) => call.body)).toEqual([{ name: 'Alex', role: 'operator', servers: ['srv-1'], hours: 168 }]);
    expect(link).toHaveValue(`http://foundry.tail1.ts.net:3000/invite#${TOKEN}`);
    await user.selectOptions(within(part).getByLabelText('How your friend connects'), 'home');
    expect(link).toHaveValue(`http://192.168.178.20:3000/invite#${TOKEN}`);
    expect(await within(part).findByRole('img', { name: 'QR code of the invitation link for Alex' })).toBeInTheDocument();

    await user.click(await within(part).findByRole('button', { name: 'Take back the invitation for Alex' }));
    expect(await within(part).findByText('No open invitations.')).toBeInTheDocument();
    expect(within(part).queryByLabelText('Invitation link')).not.toBeInTheDocument();
  });

  it('offers the widest reach first and this browser only as a last resort', () => {
    const network = networkFixture({ publicUrl: 'https://craft.example.org' }) as unknown as NetworkState;
    const tailscale = tailscaleFixture({ status: 'running', urls: ['http://a.ts.net:3000'], publicLink: { on: true, url: 'https://a.ts.net', missing: [], approvalUrl: null } }) as unknown as TailscaleState;
    expect(inviteAddresses(tailscale, network, 'http://here').map((entry) => entry.kind)).toEqual(['public', 'tailscale', 'own', 'home']);
    const local = { ...network, publicUrl: null, active: { ...network.active, host: '127.0.0.1', urls: ['http://127.0.0.1:3000', 'http://localhost:3000'] } };
    expect(inviteAddresses(undefined, local, 'http://here').map((entry) => entry.kind)).toEqual(['here']);
    expect(inviteAddresses(undefined, undefined, 'http://here')).toEqual([{ kind: 'here', url: 'http://here' }]);
  });

  it('signs an account out', async () => {
    setup();
    api.set('GET /api/auth/users', () => ({ body: [{ id: 'u-1', name: 'Mina', role: 'guest', servers: null, createdAt: 1, lastLoginAt: null }] }));
    api.set('POST /api/auth/users/u-1/logout', () => ({ body: { ended: 2 } }));
    render(<App />);
    await userEvent.click(await screen.findByRole('button', { name: 'Sign Mina out everywhere' }));
    expect(await screen.findByText('Mina was signed out everywhere.')).toBeInTheDocument();
  });
});

describe('the connection with Tailscale', () => {
  it('shows the next step for every state', async () => {
    for (const [status, text] of [
      ['missing', 'curl -fsSL https://tailscale.com/install.sh | sh'],
      ['stopped', 'sudo systemctl enable --now tailscaled'],
      ['signed-out', 'sudo tailscale up'],
      ['off', 'sudo tailscale up'],
    ] as const) {
      setup({ status });
      const { unmount } = render(<App />);
      expect(await within(await section('Connect with Tailscale')).findByText(text), status).toBeInTheDocument();
      expect(screen.getByRole('switch', { name: 'Public link' })).toBeDisabled();
      // the switch says why it is locked
      expect(screen.getByText(/Tailscale must be connected on this machine first/)).toBeInTheDocument();
      unmount();
    }
  });

  it('installs Tailscale after a question and shows where to sign in', async () => {
    const ready = { available: true, step: null, loginUrl: null, error: null };
    let current = tailscaleFixture({ setup: ready });
    setup();
    api.set('GET /api/system/tailscale', () => ({ body: current }));
    api.set('POST /api/system/tailscale/setup', () => ({ status: 202, body: (current = tailscaleFixture({ setup: { ...ready, step: 'install' } })) }));
    const user = userEvent.setup();
    render(<App />);
    const part = await section('Connect with Tailscale');
    await user.click(await within(part).findByRole('button', { name: 'Install Tailscale' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/official installation script from tailscale.com/)).toBeInTheDocument();
    expect(api.callsTo('POST /api/system/tailscale/setup')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Install Tailscale' }));
    expect(await within(part).findByRole('progressbar')).toBeInTheDocument();
    expect(api.callsTo('POST /api/system/tailscale/setup').map((call) => call.body)).toEqual([{ confirm: true }]);

    // the page follows by itself
    current = tailscaleFixture({ status: 'signed-out', setup: { ...ready, loginUrl: 'https://login.tailscale.com/a/abc' } });
    expect(await within(part).findByRole('link', { name: 'Sign in to Tailscale' }, { timeout: 6000 })).toHaveAttribute('href', 'https://login.tailscale.com/a/abc');
    current = tailscaleFixture({ status: 'running', setup: ready });
    expect(await within(part).findByText('Tailscale is connected.', {}, { timeout: 6000 })).toBeInTheDocument();
  }, 15_000);

  it('names the step that failed and connects without a question', async () => {
    setup({ status: 'off', setup: { available: true, step: null, loginUrl: null, error: { code: 'INSTALL', detail: 'E: Could not get lock' } } });
    api.set('POST /api/system/tailscale/setup', () => ({ status: 409, body: { error: { code: 'TAILSCALE_SETUP_NEEDS_LOGIN', message: 'x' } } }));
    render(<App />);
    const part = await section('Connect with Tailscale');
    expect(await within(part).findByText('E: Could not get lock')).toBeInTheDocument();
    expect(within(part).getByText('sudo tailscale up')).toBeInTheDocument();
    await userEvent.click(within(part).getByRole('button', { name: 'Connect Tailscale' }));
    expect(await within(part).findByText('Set a password for WorldFoundry first.')).toBeInTheDocument();
  });

  it('names the address and how to share the machine', async () => {
    setup({ status: 'running', dnsName: 'foundry.tail1.ts.net', urls: ['http://foundry.tail1.ts.net:3000'] });
    render(<App />);
    const part = await section('Connect with Tailscale');
    expect(await within(part).findByText('http://foundry.tail1.ts.net:3000')).toBeInTheDocument();
    expect(within(part).getByText(/Open the menu of "foundry" and choose Share/)).toBeInTheDocument();
    expect(within(part).getByText(/only port 3000/)).toBeInTheDocument();
  });

  it('keeps the public link locked until password and two-step login are set', async () => {
    setup({ status: 'running', publicLink: { on: false, url: null, missing: ['two-step'], approvalUrl: null } });
    render(<App />);
    expect(await screen.findByText(/Switch on two-step login under Network and access/)).toBeInTheDocument();
    expect(screen.queryByText(/Tailscale must be connected/)).not.toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Public link' })).toBeDisabled();
  });

  it('switches the public link on after the approval in Tailscale', async () => {
    setup({ status: 'running' });
    let approved = false;
    api.set('PUT /api/system/tailscale/public-link', () => ({
      body: tailscaleFixture({
        status: 'running',
        publicLink: approved ? { on: true, url: 'https://foundry.tail1.ts.net', missing: [], approvalUrl: null } : { on: false, url: null, missing: [], approvalUrl: 'https://login.tailscale.com/f/funnel?node=x' },
      }),
    }));
    const user = userEvent.setup();
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: 'Public link' });
    await user.click(toggle);
    expect(await screen.findByRole('link', { name: 'Allow in Tailscale' })).toHaveAttribute('href', 'https://login.tailscale.com/f/funnel?node=x');
    expect(toggle).not.toBeChecked();
    approved = true;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('https://foundry.tail1.ts.net')).toBeInTheDocument();
    expect(toggle).toBeChecked();
  });

  it('shows the command that gives WorldFoundry the right to change Tailscale', async () => {
    setup({ status: 'running' });
    api.set('PUT /api/system/tailscale/public-link', () => ({ status: 409, body: { error: { code: 'TAILSCALE_OPERATOR', message: 'x', details: { command: 'sudo tailscale set --operator=worldfoundry' } } } }));
    render(<App />);
    await userEvent.click(await screen.findByRole('switch', { name: 'Public link' }));
    expect(await screen.findByText(/sudo tailscale set --operator=worldfoundry/)).toBeInTheDocument();
  });
});

describe('the page behind an invitation link', () => {
  const signedOut = { authRequired: true, authenticated: false, credential: 'password', role: null, name: null, servers: null };
  const open = (hash: string): void => {
    let status: Record<string, unknown> = signedOut;
    const friend = { ...signedOut, authenticated: true, role: 'operator', name: 'Alex' };
    api = mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/auth/status': () => ({ body: status }),
      'POST /api/auth/invites/check': () => ({ body: { name: 'Alex', role: 'operator', expiresAt: 1 } }),
      'POST /api/auth/invites/accept': () => {
        status = friend;
        return { body: friend };
      },
    });
    window.history.replaceState(null, '', `/invite${hash}`);
  };

  it('lets the friend choose a password and opens WorldFoundry', async () => {
    open(`#${TOKEN}`);
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Welcome, Alex' })).toBeInTheDocument();
    await user.type(screen.getByLabelText('Password'), 'alex-password-1');
    await user.type(screen.getByLabelText('Repeat password'), 'alex-password');
    expect(screen.getByText('The two passwords differ.')).toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Create account' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Repeat password'), '-1');
    await user.click(submit);
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/invites/accept').map((call) => call.body)).toEqual([{ token: TOKEN, password: 'alex-password-1' }]);
    expect(window.location.pathname + window.location.hash).toBe('/');
    // the token travels in no address
    expect(api.calls.some((call) => call.url.includes(TOKEN))).toBe(false);
  });

  it('says when the link is used up or incomplete', async () => {
    open(`#${TOKEN}`);
    api.set('POST /api/auth/invites/check', () => ({ status: 404, body: { error: { code: 'INVITE_INVALID', message: 'x' } } }));
    const { unmount } = render(<App />);
    expect(await screen.findByText(/already used or was taken back/)).toBeInTheDocument();
    unmount();
    open('');
    render(<App />);
    expect(await screen.findByText(/The link is incomplete/)).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/invites/check')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'To the sign-in page' }));
    await waitFor(() => expect(window.location.pathname).toBe('/'));
    expect(await screen.findByRole('heading', { name: 'Sign-in required' })).toBeInTheDocument();
  });
});
