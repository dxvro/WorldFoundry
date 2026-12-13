import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture } from '../test/mockApi';

const job = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  serverId: 'srv-1',
  cloneId: 'srv-2',
  cloneName: 'Second',
  status: 'running',
  copiedBytes: 500_000,
  totalBytes: 2_000_000,
  warnings: [],
  warningRefs: [],
  error: null,
  errorRef: null,
  ...overrides,
});
const preview = { totalBytes: 3 * 1024 ** 3, worldBytes: 2 * 1024 ** 3, freeBytes: 10 * 1024 ** 3 };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1');
});
afterEach(() => vi.unstubAllGlobals());

async function openDialog(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: 'More actions' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Clone server' }));
  return screen.findByRole('dialog', { name: /^Clone “/ });
}

describe('cloning a server', () => {
  it('asks for name and world, shows the size and leads to the new server', async () => {
    const sent: unknown[] = [];
    let current: unknown = null;
    mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/servers/srv-1/clone/preview': () => ({ body: { preview } }),
      'GET /api/servers/srv-1/clone/job': () => ({ body: { job: current } }),
      'POST /api/servers/srv-1/clone': ({ body }) => {
        sent.push(body);
        current = job({ status: 'done', copiedBytes: 2_000_000 });
        return { status: 202, body: { job: job() } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openDialog(user);
    const name = within(dialog).getByLabelText('Name of the new server');
    expect((name as HTMLInputElement).value).toMatch(/ \(copy\)$/);
    expect(await within(dialog).findByText(/Needs about 3(\.0)? GB/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('checkbox', { name: /Copy the world too/ }));
    expect(within(dialog).getByText(/Needs about 1(\.0)? GB/)).toBeInTheDocument();
    await user.clear(name);
    expect(within(dialog).getByRole('button', { name: 'Clone' })).toBeDisabled();
    await user.type(name, 'Second');
    await user.click(within(dialog).getByRole('button', { name: 'Clone' }));
    expect(sent).toEqual([{ name: 'Second', world: false }]);
    expect(await within(dialog).findByRole('progressbar', { name: 'Progress of the copy' })).toHaveAttribute('aria-valuenow', '25');
    expect(await within(dialog).findByRole('link', { name: 'Open the new server' }, { timeout: 4000 })).toHaveAttribute('href', '/servers/srv-2');
    await user.click(within(dialog).getByRole('link', { name: 'Open the new server' }));
    expect(window.location.pathname).toBe('/servers/srv-2');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tells a failure that happened while the window was closed', async () => {
    mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/servers/srv-1/clone/preview': () => ({ body: { preview } }),
      'GET /api/servers/srv-1/clone/job': () => ({ body: { job: job({ status: 'failed', error: 'The disk is gone' }) } }),
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openDialog(user);
    expect(await within(dialog).findByText('The disk is gone')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Clone' })).toBeEnabled();
  });

  it('shows why a copy failed and lets the user try again', async () => {
    let current: unknown = null;
    mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/servers/srv-1/clone/preview': () => ({ body: { preview } }),
      'GET /api/servers/srv-1/clone/job': () => ({ body: { job: current } }),
      'POST /api/servers/srv-1/clone': () => {
        current = job({ status: 'failed', error: 'The disk is gone' });
        return { status: 202, body: { job: job({ totalBytes: 0, copiedBytes: 0 }) } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('button', { name: 'Clone' }));
    expect(await within(dialog).findByText('The disk is gone', undefined, { timeout: 4000 })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Clone' })).toBeEnabled();
  });
});
