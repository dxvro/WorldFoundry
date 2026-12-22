import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from '../test/mockApi';

let api: MockApi;
const database = { lastAt: null, lastError: null, lastCopied: null, directory: '/data/backups/_worldfoundry', files: [] };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/system/backups');
});
afterEach(() => vi.unstubAllGlobals());

describe('backup copies', () => {
  it('sets up a NAS folder and shows how the copies go', async () => {
    api = mockApi({
      ...baseRoutes(serverFixture()),
      'PUT /api/system/backup-target': (call) => ({
        body: { target: call.body, status: { reachable: true, error: null }, copies: { pending: 2, failed: 0, copied: 0 }, lastCopy: null, rclone: null, database },
      }),
    });
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Backup copies' })).closest('section') as HTMLElement;
    expect(await within(section).findByText('No copies are made.')).toBeInTheDocument();
    await user.type(within(section).getByLabelText('Folder'), '/mnt/nas/worldfoundry');
    await user.clear(within(section).getByLabelText('Copies to keep per server'));
    await user.type(within(section).getByLabelText('Copies to keep per server'), '30');
    await user.click(within(section).getByRole('button', { name: 'Set up and save' }));
    await waitFor(() => expect(api.callsTo('PUT /api/system/backup-target')).toHaveLength(1));
    expect(api.callsTo('PUT /api/system/backup-target')[0]?.body).toEqual({ kind: 'directory', target: '/mnt/nas/worldfoundry', keepLast: 30, database: true });
    expect(await within(section).findByText('The target is reachable.')).toBeInTheDocument();
    expect(within(section).getByText('0 copied · 2 waiting · 0 failed')).toBeInTheDocument();
  });

  it('says when rclone is missing', async () => {
    api = mockApi(baseRoutes(serverFixture()));
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Backup copies' })).closest('section') as HTMLElement;
    await user.click(await within(section).findByLabelText('rclone (cloud storage, SFTP, …)'));
    expect(within(section).getByText(/rclone was not found/)).toBeInTheDocument();
    expect(within(section).getByLabelText('rclone target')).toBeInTheDocument();
  });
});

describe('checking backups', () => {
  it('is switched off for all servers', async () => {
    api = mockApi({ ...baseRoutes(serverFixture()), 'PUT /api/system/backup-check': (call) => ({ body: call.body }) });
    const user = userEvent.setup();
    render(<App />);
    const section = (await screen.findByRole('heading', { name: 'Checking backups' })).closest('section') as HTMLElement;
    const toggle = await within(section).findByRole('switch', { name: /Check scheduled backups/ });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(api.callsTo('PUT /api/system/backup-check')[0]?.body).toEqual({ automatic: false }));
    expect(await within(section).findByText('Saved.')).toBeInTheDocument();
    expect(toggle).not.toBeChecked();
  });

  it('keeps the setting and says why when it was not saved', async () => {
    api = mockApi({ ...baseRoutes(serverFixture()), 'PUT /api/system/backup-check': () => ({ status: 503, body: { error: { code: 'SHUTTING_DOWN', message: 'x' } } }) });
    const user = userEvent.setup();
    render(<App />);
    const toggle = await screen.findByRole('switch', { name: /Check scheduled backups/ });
    await user.click(toggle);
    expect(await screen.findByText('The application is shutting down.')).toBeInTheDocument();
    expect(toggle).toBeChecked();
  });
});
