import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from '../test/mockApi';

let api: MockApi;

const ownerStatus = { authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null };
const operatorStatus = { authRequired: true, authenticated: true, credential: 'password', role: 'operator', name: 'Ann', servers: ['srv-1'] };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('accounts for friends', () => {
  it('lets the owner create an account limited to some servers', async () => {
    const accounts: Array<Record<string, unknown>> = [];
    api = mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/auth/status': () => ({ body: ownerStatus }),
      'GET /api/auth/users': () => ({ body: accounts }),
      'POST /api/auth/users': (call) => {
        const { password: _password, ...input } = call.body as Record<string, unknown>;
        const created = { id: 'u-1', createdAt: 1, lastLoginAt: null, ...input };
        accounts.push(created);
        return { status: 201, body: created };
      },
    });
    window.history.replaceState(null, '', '/system/friends');
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Accounts for friends' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('No accounts yet.')).toBeInTheDocument();

    await userEvent.click(within(section).getByRole('button', { name: 'Add account' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.type(within(dialog).getByLabelText('Name'), 'Ann');
    await userEvent.type(within(dialog).getByLabelText('Password'), 'ann-password-1');
    await userEvent.click(within(dialog).getByLabelText('Only these servers:'));
    const create = within(dialog).getByRole('button', { name: 'Create account' });
    // a server list without any server would lock the account out
    expect(create).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Survival' }));
    await userEvent.click(create);

    await waitFor(() => expect(api.callsTo('POST /api/auth/users')).toHaveLength(1));
    expect(api.callsTo('POST /api/auth/users')[0]?.body).toEqual({ name: 'Ann', password: 'ann-password-1', role: 'operator', servers: ['srv-1'] });
    expect(await within(section).findByText('The account "Ann" was created.')).toBeInTheDocument();
    expect(await within(section).findByText(/Survival · Never signed in/)).toBeInTheDocument();
  });

  it('shows the activity log with readable actions', async () => {
    api = mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/auth/status': () => ({ body: ownerStatus }),
      'GET /api/activity': () => ({
        body: {
          entries: [
            { id: 3, at: 1_700_000_000_000, actorKind: 'member', actorName: 'Ann', action: 'POST /api/servers/:serverId/start', serverId: 'srv-1', detail: '{"status":200}' },
            { id: 2, at: 1_700_000_000_000, actorKind: 'anonymous', actorName: null, action: 'login.failed', serverId: null, detail: '{"ip":"10.0.0.9","name":"Bob"}' },
          ],
          nextBefore: null,
        },
      }),
    });
    window.history.replaceState(null, '', '/system/activity');
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Activity' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('Started the server')).toBeInTheDocument();
    expect(within(section).getByText('Ann')).toBeInTheDocument();
    expect(within(section).getByText('Failed sign-in')).toBeInTheDocument();
    expect(within(section).getByText('Bob · 10.0.0.9')).toBeInTheDocument();
  });

  it('gives operators the servers but not WorldFoundry itself', async () => {
    api = mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1', name: 'Survival' })),
      'GET /api/auth/status': () => ({ body: operatorStatus }),
      'POST /api/auth/me/password': () => ({ body: operatorStatus }),
    });
    window.history.replaceState(null, '', '/');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'New server' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Usage' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'Account' }));

    expect(await screen.findByRole('heading', { name: 'Your account' })).toBeInTheDocument();
    expect(screen.getByText('Signed in as Ann (Operator).')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Accounts for friends' })).not.toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Current password'), 'ann-password-1');
    await userEvent.type(screen.getByLabelText('New password'), 'ann-password-2');
    await userEvent.click(screen.getByRole('button', { name: 'Change password' }));
    expect(await screen.findByText('Your password was changed.')).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/me/password')[0]?.body).toEqual({ currentPassword: 'ann-password-1', newPassword: 'ann-password-2' });
  });

  it('signs in with a name', async () => {
    let signedIn = false;
    api = mockApi({
      ...baseRoutes(serverFixture({ id: 'srv-1' })),
      'GET /api/auth/status': () => ({ body: signedIn ? operatorStatus : { ...operatorStatus, authenticated: false, role: null, name: null } }),
      'POST /api/auth/login': () => {
        signedIn = true;
        return { body: operatorStatus };
      },
    });
    window.history.replaceState(null, '', '/');
    render(<App />);
    await userEvent.type(await screen.findByLabelText('Name (own account only)'), 'Ann');
    await userEvent.type(screen.getByLabelText('Password'), 'ann-password-1');
    await userEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    expect(api.callsTo('POST /api/auth/login')[0]?.body).toEqual({ password: 'ann-password-1', username: 'Ann' });
  });
});
