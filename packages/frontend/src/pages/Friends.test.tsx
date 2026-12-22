import { act, render, screen, waitFor, within } from '@testing-library/react';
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

  it('shows the command of the installation instead of the steps by hand where it helps', async () => {
    const command = 'sudo worldfoundry setup-tailscale';
    for (const status of ['missing', 'stopped', 'signed-out'] as const) {
      setup({ status, setup: { command } });
      const { unmount } = render(<App />);
      const part = await section('Connect with Tailscale');
      expect(await within(part).findByText(command), status).toBeInTheDocument();
      expect(within(part).getByRole('button', { name: `Copy ${command}` })).toBeInTheDocument();
      expect(within(part).getByText(/Why in a terminal\?/)).toBeInTheDocument();
      expect(within(part).getByText(/First stop servers with mods you do not trust/)).toBeInTheDocument();
      expect(within(part).queryByText(/sudo tailscale up|systemctl|curl/)).not.toBeInTheDocument();
      // nothing here starts the setup
      expect(within(part).getAllByRole('button').map((button) => button.textContent)).not.toContain('Install Tailscale');
      unmount();
    }
    setup({ status: 'off', setup: { command } });
    render(<App />);
    expect(await within(await section('Connect with Tailscale')).findByText('sudo tailscale up')).toBeInTheDocument();
    expect(screen.queryByText(command)).not.toBeInTheDocument();
  });

  it('notices by itself when Tailscale is connected, and asks no more after that', async () => {
    let current = tailscaleFixture({ setup: { command: 'sudo worldfoundry setup-tailscale' } });
    setup();
    api.set('GET /api/system/tailscale', () => ({ body: current }));
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      render(<App />);
      const part = await section('Connect with Tailscale');
      expect(await within(part).findByText('Tailscale was not found on this machine.')).toBeInTheDocument();
      current = tailscaleFixture({ status: 'signed-out', setup: { command: 'sudo worldfoundry setup-tailscale' } });
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(await within(part).findByText('Tailscale is not signed in on this machine.')).toBeInTheDocument();
      current = tailscaleFixture({ status: 'running', urls: ['http://100.1.2.3:3000'] });
      await act(() => vi.advanceTimersByTimeAsync(6000));
      expect(await within(part).findByText('Tailscale is connected.')).toBeInTheDocument();
      const asked = api.callsTo('GET /api/system/tailscale').length;
      await act(() => vi.advanceTimersByTimeAsync(30_000));
      expect(api.callsTo('GET /api/system/tailscale')).toHaveLength(asked);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks only while it is visible, and keeps an error in place meanwhile', async () => {
    setup();
    let hidden = false;
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => hidden);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const count = (): number => api.callsTo('GET /api/system/tailscale').length;
    const wait = (ms: number): Promise<unknown> => act(() => vi.advanceTimersByTimeAsync(ms));
    const show = (value: boolean): Promise<unknown> =>
      act(async () => {
        hidden = !value;
        document.dispatchEvent(new Event('visibilitychange'));
      });
    try {
      render(<App />);
      const part = await section('Connect with Tailscale');
      expect(await within(part).findByText('Tailscale was not found on this machine.')).toBeInTheDocument();
      await wait(6000);
      expect(count()).toBeGreaterThan(1);

      await show(false);
      let before = count();
      await wait(30_000);
      expect(count()).toBe(before);
      await show(true);
      expect(count()).toBe(before + 1);

      // the tab stays built behind another one
      await act(async () => screen.getByRole('link', { name: 'Activity' }).click());
      await wait(100);
      before = count();
      await wait(30_000);
      expect(count()).toBe(before);
      await act(async () => screen.getByRole('link', { name: 'Friends' }).click());
      await wait(6000);
      expect(count()).toBeGreaterThan(before);

      api.set('GET /api/system/tailscale', () => ({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: 'x' } } }));
      await wait(6000);
      expect(within(part).getByRole('alert')).toBeInTheDocument();
      // an answer that takes its time: the notice stays
      let answer = (): void => undefined;
      const slow = new Promise<void>((resolve) => (answer = resolve));
      api.set('GET /api/system/tailscale', () => {
        const body = new ReadableStream({
          start: async (stream) => {
            await slow;
            stream.enqueue(new TextEncoder().encode(JSON.stringify(tailscaleFixture())));
            stream.close();
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
      });
      before = count();
      await wait(6000);
      expect(count()).toBe(before + 1);
      expect(within(part).getByRole('alert')).toBeInTheDocument();
      answer();
      await wait(100);
      expect(within(part).queryByRole('alert')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it('still names what older versions wrote into the activity log', async () => {
    setup({}, '/system/activity');
    const entry = { at: 1, actorName: null, serverId: null, detail: null };
    api.set('GET /api/activity', () => ({
      body: { entries: [{ ...entry, id: 2, actorKind: 'system', action: 'tailscale.setup' }, { ...entry, id: 1, actorKind: 'owner', action: 'POST /api/system/tailscale/setup' }], nextBefore: null },
    }));
    render(<App />);
    expect(await screen.findByText('Set up Tailscale')).toBeInTheDocument();
    expect(screen.getByText('Started setting up Tailscale')).toBeInTheDocument();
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
