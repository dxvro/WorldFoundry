import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { FakeSocket } from '../test/fakes';
import { baseRoutes, mockApi, serverFixture } from '../test/mockApi';

const name = '2026-12-01T03-00-00Z-auto-1a2b3c4d.tar.gz';
const archive = { name, createdAt: '2026-12-01T03:00:00.000Z', kind: 'auto', sizeBytes: 2_000_000, local: false };
const job = (overrides: Record<string, unknown>): Record<string, unknown> => ({ id: 'j1', serverId: 'srv-1', folder: 'srv-1', name, status: 'running', phase: 'download', sizeBytes: 2_000_000, doneBytes: 1_000_000, backupId: null, localFile: null, error: null, errorRef: null, ...overrides });
const schedule = { mode: 'off', intervalHours: null, times: [], everyDays: 1, timeZone: 'UTC', keepLast: 5, includeConfig: false, nextRunAt: null };

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('copies on the backup target', () => {
  it('brings a missing copy of a server back and shows how it ended', async () => {
    window.history.replaceState(null, '', '/servers/srv-1/backups');
    const sent: unknown[] = [];
    let jobs: unknown[] = [];
    mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/servers/srv-1/backups': () => ({ body: { backups: [], schedule, totalBytes: 0, freeBytes: null, running: false, whileRunning: 'pause' } }),
      'GET /api/system/backup-target/copies': () => ({
        body: { servers: [{ id: 'srv-1', name: 'Survival', game: 'minecraft', exists: true, archives: [archive, { ...archive, name: 'here', local: true }] }], databases: [] },
      }),
      'GET /api/system/backup-target/copies/jobs': () => ({ body: { jobs } }),
      'POST /api/system/backup-target/copies/fetch': ({ body }) => {
        sent.push(body);
        jobs = [job({ status: 'failed', error: 'The disk is gone' })];
        return { status: 202, body: { job: job({}) } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'From the backup target' }));
    const dialog = await screen.findByRole('dialog', { name: 'Copies on the backup target' });
    const buttons = await within(dialog).findAllByRole('button', { name: /Bring back the backup from/ });
    expect(buttons).toHaveLength(1);
    await user.click(buttons[0] as HTMLElement);
    expect(sent).toEqual([{ serverId: 'srv-1', name }]);
    expect(await within(dialog).findByText(/Being brought back: .* of /)).toBeInTheDocument();
    expect(await within(dialog).findByText('Not brought back: The disk is gone', undefined, { timeout: 4000 })).toBeInTheDocument();
  });

  it('asks for a server of the same game for the copies of a deleted server', async () => {
    window.history.replaceState(null, '', '/system/backups');
    const sent: unknown[] = [];
    mockApi({
      ...baseRoutes(serverFixture()),
      'GET /api/system/backup-target': () => ({
        body: {
          target: { kind: 'directory', target: '/mnt/nas', keepLast: 14, database: true },
          status: { reachable: true, error: null },
          copies: { copied: 1, pending: 0, failed: 0 },
          lastCopy: null,
          rclone: null,
          database: { lastAt: null, lastError: null, lastCopied: null, directory: '/data/backups/_worldfoundry', files: [] },
        },
      }),
      'GET /api/system/backup-target/copies': () => ({
        body: { servers: [{ id: 'gone', name: 'Old World', game: 'minecraft', exists: false, archives: [archive] }], databases: [{ name: 'worldfoundry-2026-12-01T03-00-00Z.db', createdAt: archive.createdAt, sizeBytes: 5, localFile: null }] },
      }),
      'GET /api/system/backup-target/copies/jobs': () => ({ body: { jobs: [] } }),
      'POST /api/system/backup-target/copies/fetch': ({ body }) => {
        sent.push(body);
        return { status: 202, body: { job: job({ folder: 'gone' }) } };
      },
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Browse copies' }));
    const dialog = await screen.findByRole('dialog', { name: 'Copies on the backup target' });
    const section = (await within(dialog).findByRole('heading', { name: /Old World/ })).closest('section') as HTMLElement;
    const button = within(section).getByRole('button', { name: /Bring back the backup from/ });
    expect(button).toBeDisabled();
    await user.selectOptions(within(section).getByLabelText('Bring back into'), 'srv-1');
    await user.click(button);
    await waitFor(() => expect(sent).toEqual([{ serverId: 'gone', name, targetServerId: 'srv-1' }]));
    expect(within(dialog).getByRole('heading', { name: 'Database of WorldFoundry' })).toBeInTheDocument();
  });
});
