import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, systemFixture, type MockApi } from '../../test/mockApi';

const ROUTE = 'POST /api/servers/srv-1/reset-world';
const BACKUP = /Back up the world first/;
const WITHOUT = /Without a backup/;

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

const show = (overrides: Record<string, unknown> = {}, platform = 'linux'): void => {
  api = mockApi({
    ...baseRoutes(serverFixture(overrides)),
    'GET /api/system': () => ({ body: systemFixture({ platform }) }),
    'GET /api/servers/srv-1/backups': () => ({ body: { backups: [], schedule: { mode: 'off', intervalHours: null, times: [], everyDays: 1, timeZone: 'UTC', keepLast: 7, includeConfig: false, nextRunAt: null }, totalBytes: 0, freeBytes: null, running: false } }),
    [ROUTE]: ({ body }) => ({ body: { safety: (body as { backup: boolean }).backup ? { id: 'b1' } : null } }),
  });
  window.history.replaceState(null, '', '/servers/srv-1/backups');
  render(<App />);
};
const satisfactory = { game: 'satisfactory', loader: 'vanilla', mcVersion: '', gameSettings: JSON.stringify({ branch: 'public', reliablePort: 8888 }) };
const openButton = (): Promise<HTMLElement> => screen.findByRole('button', { name: 'Reset world …' });
const openDialog = async (user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> => {
  await user.click(await openButton());
  return screen.findByRole('dialog', { name: 'Reset the world of this server?' });
};

describe('resetting the world', () => {
  it('backs up first unless told otherwise, and says where the old world is', async () => {
    show();
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    expect(within(dialog).getByText(/characters and progress of the players/)).toBeInTheDocument();
    expect(within(dialog).getByText(/What stays:/)).toBeInTheDocument();
    expect(within(dialog).getByRole('radio', { name: BACKUP })).toBeChecked();
    await user.click(within(dialog).getByRole('button', { name: 'Back up and reset world' }));
    expect(await screen.findByText(/in the Backups list as a safety backup/)).toBeInTheDocument();
    expect(api.callsTo(ROUTE).map((call) => call.body)).toEqual([{ backup: true }]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('asks for the name of the server without a backup', async () => {
    show();
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    expect(within(dialog).queryByLabelText(/Type the name/)).not.toBeInTheDocument();
    await user.click(within(dialog).getByRole('radio', { name: WITHOUT }));
    const confirm = within(dialog).getByRole('button', { name: 'Reset world without a backup' });
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type the name “Survival”/), 'Surviva');
    expect(confirm).toBeDisabled();
    await user.type(within(dialog).getByLabelText(/Type the name/), 'l');
    await user.click(confirm);
    expect(await screen.findByText('The world was reset')).toBeInTheDocument();
    expect(screen.queryByText(/safety backup\.$/)).not.toBeInTheDocument();
    expect(api.callsTo(ROUTE).map((call) => call.body)).toEqual([{ backup: false }]);
  });

  it('forgets the choice when the dialog is closed', async () => {
    show();
    const user = userEvent.setup();
    let dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('radio', { name: WITHOUT }));
    await user.type(within(dialog).getByLabelText(/Type the name/), 'Survival');
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    dialog = await openDialog(user);
    expect(within(dialog).getByRole('radio', { name: BACKUP })).toBeChecked();
    await user.click(within(dialog).getByRole('radio', { name: WITHOUT }));
    expect(within(dialog).getByLabelText(/Type the name/)).toHaveValue('');
  });

  it('is not possible while the server runs', async () => {
    show({ status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 25565 } });
    const button = await openButton();
    expect(button).toBeDisabled();
    expect(within(button.closest('section') as HTMLElement).getByText('Only possible while the server is stopped')).toBeInTheDocument();
  });

  it('shows why it failed and stays open', async () => {
    show();
    api.set(ROUTE, () => ({ status: 409, body: { error: { code: 'WORLD_RESET_NO_WORLD', message: 'x' } } }));
    const user = userEvent.setup();
    const dialog = await openDialog(user);
    await user.click(within(dialog).getByRole('button', { name: 'Back up and reset world' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent('The world was not reset');
    expect(alert).toHaveTextContent('has no world yet');
    expect(within(dialog).getByRole('button', { name: 'Back up and reset world' })).toBeEnabled();
  });

  it('is offered for Satisfactory on Linux', async () => {
    show(satisfactory);
    expect(await openButton()).toBeEnabled();
    // the game does not create a world by itself
    const manual = /create a new game in the Server Manager/;
    expect(screen.getByText(manual)).toHaveTextContent('Removes the world. After the next start');
    const user = userEvent.setup();
    await user.click(within(await openDialog(user)).getByRole('button', { name: 'Back up and reset world' }));
    expect((await screen.findByText('The world was reset')).parentElement).toHaveTextContent(manual);
    expect(screen.queryByText(/creates a new one/)).not.toBeInTheDocument();
  });

  it('is not offered for Satisfactory on Windows', async () => {
    show(satisfactory, 'win32');
    await screen.findByRole('heading', { name: 'Import and export world' });
    await waitFor(() => expect(api.callsTo('GET /api/system').length).toBeGreaterThan(0));
    expect(screen.queryByRole('button', { name: 'Reset world …' })).not.toBeInTheDocument();
  });
});
