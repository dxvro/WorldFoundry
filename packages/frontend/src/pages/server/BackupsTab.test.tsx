import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { changeOnAppearance } from '../../test/firstInput';
import { baseRoutes, json, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';
import { intervalLabel, parseKeepLast } from './BackupsTab';

const backup = (id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id,
  serverId: 'srv-1',
  kind: 'manual',
  status: 'ok',
  fileName: `${id}.tar.gz`,
  sizeBytes: 5 * 1024 * 1024,
  rawBytes: 9 * 1024 * 1024,
  includesConfig: false,
  levelName: 'world',
  worlds: ['world', 'world_nether'],
  note: null,
  error: null,
  createdAt: '2025-03-01T10:00:00.000Z',
  finishedAt: '2025-03-01T10:00:05.000Z',
  ...overrides,
});

const OFF_SCHEDULE = { mode: 'off', intervalHours: null, times: [], everyDays: 1, timeZone: 'UTC', keepLast: 7, includeConfig: false, nextRunAt: null };
const listBody = (backups: Array<Record<string, unknown>>, schedule: Record<string, unknown> = OFF_SCHEDULE): { body: unknown } => ({
  body: { backups, schedule, totalBytes: backups.reduce((sum, entry) => sum + Number(entry['sizeBytes']), 0), freeBytes: 50 * 1024 ** 3, running: false, whileRunning: 'pause' },
});

let api: MockApi;
let backups: Array<Record<string, unknown>>;

function setup(status: Record<string, unknown> = offline): void {
  backups = [backup('b1'), backup('b2', { kind: 'auto', createdAt: '2025-03-02T10:00:00.000Z' }), backup('b3', { kind: 'safety', status: 'failed', error: 'Nicht genug freier Speicherplatz', sizeBytes: 0 })];
  api = mockApi({
    ...baseRoutes(serverFixture({ status })),
    'GET /api/servers/srv-1/backups': () => listBody(backups),
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/backups');
});
afterEach(() => vi.unstubAllGlobals());

describe('helpers', () => {
  it('reads the keep-last field strictly', () => {
    expect(parseKeepLast('7')).toBe(7);
    expect(parseKeepLast(' 100 ')).toBe(100);
    for (const bad of ['0', '101', '-1', '1,5', 'abc', '', '1e2']) expect(parseKeepLast(bad)).toBeNull();
  });

  it('words the intervals', () => {
    expect([1, 6, 24, 168].map(intervalLabel)).toEqual(['Every hour', 'Every 6 hours', 'Every day', 'Every week']);
  });
});

describe('backups tab', () => {
  it('lists date, size, kind and status with the matching actions', async () => {
    setup();
    render(<App />);
    const rows = await screen.findAllByTestId('backup-row');
    expect(rows).toHaveLength(3);
    const manual = rows.find((entry) => within(entry).queryByText('Manual') !== null) as HTMLElement;
    expect(within(manual).getByText('Done')).toBeInTheDocument();
    expect(manual).toHaveTextContent('5 MB');
    expect(manual).toHaveTextContent('world, world_nether');
    const download = within(manual).getByRole('link', { name: /^Download backup/ });
    expect(download).toHaveAttribute('href', '/api/servers/srv-1/backups/b1/download');
    expect(within(manual).getByRole('button', { name: 'Restore' })).toBeEnabled();
    const failed = rows.find((entry) => within(entry).queryByText('Safety') !== null) as HTMLElement;
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    expect(failed).toHaveTextContent('Nicht genug freier Speicherplatz');
    expect(within(failed).queryByRole('link')).not.toBeInTheDocument();
    expect(within(failed).queryByRole('button', { name: 'Restore' })).not.toBeInTheDocument();
    expect(screen.getByText(/3 backups, 10 MB in total/)).toBeInTheDocument();
  });

  it('creates a backup and passes the config option', async () => {
    setup();
    api.set('POST /api/servers/srv-1/backups', () => ({ status: 202, body: { backup: backup('b4', { status: 'running' }) } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    await user.click(screen.getByRole('checkbox', { name: /Include configuration files/ }));
    await user.click(screen.getByRole('button', { name: 'Create backup' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    expect(api.callsTo('POST /api/servers/srv-1/backups')[0]?.body).toEqual({ includeConfig: true });
  });

  it('restores only after a confirmation that names the safety backup', async () => {
    setup();
    api.set('POST /api/servers/srv-1/backups/b1/restore', () => ({ body: { backup: backup('b1'), safety: backup('s1', { kind: 'safety' }), warnings: ['The world is called “world”, the server uses “other”.'] } }));
    const user = userEvent.setup();
    render(<App />);
    const rows = await screen.findAllByTestId('backup-row');
    const manual = rows.find((entry) => within(entry).queryByText('Manual') !== null) as HTMLElement;
    await user.click(within(manual).getByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore backup?' });
    expect(dialog).toHaveTextContent('safety backup');
    expect(api.callsTo('POST /api/servers/srv-1/backups/b1/restore')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('The backup was restored')).toBeInTheDocument();
    expect(screen.getByText(/uses “other”/)).toBeInTheDocument();
  });

  it('shows the backend error of a failed restore inside the dialog', async () => {
    setup();
    api.set('POST /api/servers/srv-1/backups/b1/restore', () => ({ status: 422, body: { error: { code: 'ARCHIVE_CORRUPT', message: 'The archive is damaged or incomplete.' } } }));
    const user = userEvent.setup();
    render(<App />);
    const rows = await screen.findAllByTestId('backup-row');
    await user.click(within(rows.find((entry) => within(entry).queryByText('Manual') !== null) as HTMLElement).getByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore backup?' });
    await user.click(within(dialog).getByRole('button', { name: 'Restore' }));
    expect(await within(dialog).findByText('The archive is damaged or incomplete.')).toBeInTheDocument();
  });

  it('deletes after confirmation', async () => {
    setup();
    api.set('DELETE /api/servers/srv-1/backups/b2', () => ({ body: { deleted: true } }));
    const user = userEvent.setup();
    render(<App />);
    const rows = await screen.findAllByTestId('backup-row');
    const auto = rows.find((entry) => within(entry).queryByText('Automatic') !== null) as HTMLElement;
    await user.click(within(auto).getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete backup?' });
    expect(api.callsTo('DELETE /api/servers/srv-1/backups/b2')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.callsTo('DELETE /api/servers/srv-1/backups/b2')).toHaveLength(1));
  });

  it('blocks restoring while the server runs and says that saving pauses briefly', async () => {
    setup({ ...offline, state: 'online', pid: 1, startedAt: Date.now(), port: 25565 });
    render(<App />);
    const rows = await screen.findAllByTestId('backup-row');
    const manual = rows.find((entry) => within(entry).queryByText('Manual') !== null) as HTMLElement;
    expect(within(manual).getByRole('button', { name: 'Restore' })).toBeDisabled();
    expect(screen.getByText(/saving pauses briefly/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create backup' })).toBeEnabled();
  });

  it('asks before a backup that restarts a running server of a game without a save command', async () => {
    api = mockApi({
      ...baseRoutes(serverFixture({ game: 'valheim', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 2456, status: { ...offline, state: 'online', pid: 1, startedAt: Date.now(), port: 2456 } })),
      'GET /api/servers/srv-1/backups': () => ({ body: { ...(listBody([]).body as object), whileRunning: 'restart', schedule: { ...OFF_SCHEDULE, mode: 'hours', intervalHours: 6 } } }),
      'POST /api/servers/srv-1/backups': () => ({ status: 202, body: { backup: backup('b9', { status: 'running' }) } }),
    });
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText(/the server stops briefly/)).toBeInTheDocument();
    expect(screen.getByText(/the backup waits, at most 3 hours/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Create backup' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restart the server for the backup?' });
    expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(0);
    await user.click(within(dialog).getByRole('button', { name: 'Stop, back up and start' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    expect(api.callsTo('POST /api/servers/srv-1/backups')[0]?.body).toEqual({ includeConfig: false, restart: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('refuses to start a backup while the server starts or stops', async () => {
    setup({ ...offline, state: 'stopping', pid: 1, startedAt: Date.now(), port: 25565 });
    render(<App />);
    await screen.findAllByTestId('backup-row');
    expect(screen.getByRole('button', { name: 'Create backup' })).toBeDisabled();
  });

  it('saves a schedule every few hours and the retention', async () => {
    setup();
    api.set('PATCH /api/servers/srv-1/backups/schedule', (call) => ({ body: { schedule: { ...OFF_SCHEDULE, ...(call.body as object) } } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    const save = screen.getByRole('button', { name: 'Save schedule' });
    expect(save).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Automatic backup'), 'hours');
    await user.selectOptions(screen.getByLabelText('Interval'), '8');
    const keep = screen.getByLabelText('Automatic backups to keep');
    await user.clear(keep);
    await user.type(keep, '3');
    await user.click(save);
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/backups/schedule')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1/backups/schedule')[0]?.body).toEqual({ mode: 'hours', intervalHours: 8, keepLast: 3 });
  });

  it('saves set times of day, every n days, in the time zone of the browser', async () => {
    setup();
    api.set('PATCH /api/servers/srv-1/backups/schedule', (call) => ({ body: { schedule: { ...OFF_SCHEDULE, ...(call.body as object) } } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    await user.selectOptions(screen.getByLabelText('Automatic backup'), 'times');
    fireEvent.change(screen.getByLabelText('Time 1'), { target: { value: '04:30' } });
    await user.click(screen.getByRole('button', { name: 'Add time' }));
    fireEvent.change(screen.getByLabelText('Time 2'), { target: { value: '16:00' } });
    await user.click(screen.getByRole('button', { name: 'Add time' }));
    // a duplicate is sent once, the list is sorted
    fireEvent.change(screen.getByLabelText('Time 3'), { target: { value: '04:30' } });
    await user.selectOptions(screen.getByLabelText('Repeat'), '2');
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(screen.getByText(new RegExp(`Times in ${zone.replace('/', '\\/')}`))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save schedule' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/backups/schedule')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1/backups/schedule')[0]?.body).toEqual({ mode: 'times', times: ['04:30', '16:00'], everyDays: 2, timeZone: zone });
  });

  it('removes a time and refuses an empty one', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    await user.selectOptions(screen.getByLabelText('Automatic backup'), 'times');
    // the only time cannot be removed
    expect(screen.getByRole('button', { name: 'Remove 03:00' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Add time' }));
    await user.click(screen.getByRole('button', { name: 'Remove 03:00' }));
    expect(screen.queryByLabelText('Time 2')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Time 1')).toHaveValue('12:00');
    fireEvent.change(screen.getByLabelText('Time 1'), { target: { value: '' } });
    expect(screen.getByText(/Please enter every time/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  });

  it('shows the saved schedule with the next run and warns before fewer copies are kept', async () => {
    setup();
    backups = [backup('a1', { kind: 'auto' }), backup('a2', { kind: 'auto' }), backup('a3', { kind: 'auto' })];
    api.set('GET /api/servers/srv-1/backups', () =>
      listBody(backups, { ...OFF_SCHEDULE, mode: 'times', times: ['03:00', '15:00'], everyDays: 3, timeZone: 'Europe/Berlin', keepLast: 3, nextRunAt: '2030-01-02T02:00:00.000Z' }),
    );
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    expect(screen.getByLabelText('Automatic backup')).toHaveValue('times');
    expect(screen.getByLabelText('Time 1')).toHaveValue('03:00');
    expect(screen.getByLabelText('Time 2')).toHaveValue('15:00');
    expect(screen.getByLabelText('Repeat')).toHaveValue('3');
    expect(screen.getByText(/Times in Europe\/Berlin/)).toBeInTheDocument();
    expect(screen.getByText(/Next automatic backup:/)).toBeInTheDocument();
    const keep = screen.getByLabelText('Automatic backups to keep');
    await user.clear(keep);
    await user.type(keep, '1');
    expect(screen.getByText('Saving deletes up to 2 automatic backups right away, broken ones first, then the oldest.')).toBeInTheDocument();
    expect(screen.getByText(/Only the newest automatic backup is kept/)).toBeInTheDocument();
  });

  it('keeps a number that is entered as soon as the schedule appears', async () => {
    setup();
    const entered = changeOnAppearance(() => screen.queryByLabelText('Automatic backups to keep'), '1');
    render(<App />);
    await entered;
    await screen.findAllByTestId('backup-row');
    expect(screen.getByLabelText('Automatic backups to keep')).toHaveValue('1');
  });

  it('rejects a keep-last value outside 1 to 100 without calling the backend', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    const keep = screen.getByLabelText('Automatic backups to keep');
    await user.clear(keep);
    await user.type(keep, '0');
    expect(await screen.findByText('Please enter a number from 1 to 100.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  });

  it('shows an empty state without backups', async () => {
    setup();
    backups.length = 0;
    render(<App />);
    expect(await screen.findByText(/No backups yet/)).toBeInTheDocument();
    expect(screen.getByText(/set a schedule below/)).toBeInTheDocument();
  });

  it('reads the list again when the backend reports a change', async () => {
    setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');
    const before = api.callsTo('GET /api/servers/srv-1/backups').length;
    backups.push(backup('b9', { createdAt: '2025-04-01T10:00:00.000Z' }));
    FakeSocket.last.open();
    FakeSocket.last.receive({ type: 'backup.changed', serverId: 'srv-1', backupId: 'b9', kind: 'manual', status: 'ok', error: null });
    await waitFor(() => expect(api.callsTo('GET /api/servers/srv-1/backups').length).toBeGreaterThan(before));
    await waitFor(() => expect(screen.getAllByTestId('backup-row')).toHaveLength(4));
  });

  it('keeps the backup list and unsaved schedule edits when a backup event arrives', async () => {
    setup();
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    act(() => FakeSocket.last.open());
    await screen.findAllByTestId('backup-row');

    await user.selectOptions(screen.getByLabelText('Automatic backup'), 'hours');
    const keep = screen.getByLabelText('Automatic backups to keep');
    await user.clear(keep);
    await user.type(keep, '12');

    // hold the reload open so we can check that neither the list nor the schedule unmounts meanwhile
    const baseFetch = globalThis.fetch;
    let resolveReload!: (response: Response) => void;
    let reloadStarted = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if ((init?.method ?? 'GET') === 'GET' && String(input).startsWith('/api/servers/srv-1/backups')) {
          reloadStarted = true;
          return new Promise<Response>((resolve) => {
            resolveReload = resolve;
          });
        }
        return baseFetch(input, init);
      }),
    );

    const nextBackups = [...backups, backup('b9', { createdAt: '2025-04-01T10:00:00.000Z' })];
    act(() => FakeSocket.last.receive({ type: 'backup.changed', serverId: 'srv-1', backupId: 'b9', kind: 'manual', status: 'ok', error: null }));
    await waitFor(() => expect(reloadStarted).toBe(true));

    expect(screen.getAllByTestId('backup-row')).toHaveLength(3);
    expect(screen.queryByText('Loading backups …')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Automatic backup')).toHaveValue('hours');
    expect(screen.getByLabelText('Automatic backups to keep')).toHaveValue('12');

    act(() => resolveReload(json(200, listBody(nextBackups).body)));
    await waitFor(() => expect(screen.getAllByTestId('backup-row')).toHaveLength(4));
    expect(screen.getByLabelText('Automatic backup')).toHaveValue('hours');
    expect(screen.getByLabelText('Automatic backups to keep')).toHaveValue('12');
  });

  it('does not reload twice when creating a backup while the event socket is open', async () => {
    setup();
    api.set('POST /api/servers/srv-1/backups', () => ({ status: 202, body: { backup: backup('b4', { status: 'running' }) } }));
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
    act(() => FakeSocket.last.open());
    await screen.findAllByTestId('backup-row');
    const before = api.callsTo('GET /api/servers/srv-1/backups').length;

    await user.click(screen.getByRole('button', { name: 'Create backup' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    act(() => FakeSocket.last.receive({ type: 'backup.changed', serverId: 'srv-1', backupId: 'b4', kind: 'manual', status: 'running', error: null }));
    await waitFor(() => expect(api.callsTo('GET /api/servers/srv-1/backups')).toHaveLength(before + 1));
  });

  it('sends an optional note when creating a manual backup and clears the field afterwards', async () => {
    setup();
    api.set('POST /api/servers/srv-1/backups', () => ({ status: 202, body: { backup: backup('b4', { status: 'running', note: 'Before Nether reset', noteRef: null }) } }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('backup-row');

    const noteInput = screen.getByLabelText('Note (optional)');
    await user.type(noteInput, '  Before Nether reset  ');
    await user.click(screen.getByRole('button', { name: 'Create backup' }));
    await waitFor(() => expect(api.callsTo('POST /api/servers/srv-1/backups')).toHaveLength(1));
    expect(api.callsTo('POST /api/servers/srv-1/backups')[0]?.body).toEqual({ includeConfig: false, note: 'Before Nether reset' });
    expect(noteInput).toHaveValue('');
  });

  it('edits and clears a backup note, replacing any generated noteRef cleanly', async () => {
    setup();
    backups = [
      backup('b1', {
        kind: 'safety',
        note: 'Created automatically before the world was replaced by an import.',
        noteRef: { key: 'BACKUP_NOTE_BEFORE_IMPORT' },
      }),
    ];
    api.set('PATCH /api/servers/srv-1/backups/b1', (call) => {
      const nextNote = (call.body as { note: string | null }).note;
      backups[0] = { ...(backups[0] as object), note: nextNote, noteRef: null };
      return { body: { backup: backups[0] } };
    });

    const user = userEvent.setup();
    render(<App />);
    const row = (await screen.findAllByTestId('backup-row'))[0] as HTMLElement;
    expect(row).toHaveTextContent('Created automatically before the world was replaced by an import.');

    await user.click(within(row).getByRole('button', { name: 'Edit note' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit backup note' });
    const input = within(dialog).getByLabelText('Note');
    expect(input).toHaveValue('Created automatically before the world was replaced by an import.');
    await user.clear(input);
    await user.type(input, 'Keep this snapshot');
    await user.click(within(dialog).getByRole('button', { name: 'Save note' }));

    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/backups/b1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1/backups/b1')[0]?.body).toEqual({ note: 'Keep this snapshot' });
    await waitFor(() => expect(screen.getAllByTestId('backup-row')[0]).toHaveTextContent('Keep this snapshot'));

    // Clear the note back to null
    await user.click(within(screen.getAllByTestId('backup-row')[0] as HTMLElement).getByRole('button', { name: 'Edit note' }));
    const dialog2 = await screen.findByRole('dialog', { name: 'Edit backup note' });
    await user.clear(within(dialog2).getByLabelText('Note'));
    await user.click(within(dialog2).getByRole('button', { name: 'Save note' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1/backups/b1')).toHaveLength(2));
    expect(api.callsTo('PATCH /api/servers/srv-1/backups/b1')[1]?.body).toEqual({ note: null });
    await waitFor(() => expect(screen.getAllByTestId('backup-row')[0]).not.toHaveTextContent('Keep this snapshot'));
  });
});

describe('checking backups', () => {
  const checkOf = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ progress: null, state: null, at: null, error: null, errorRef: null, ...over });
  const BROKEN = checkOf({ state: 'broken', at: '2025-03-03T10:00:00.000Z', error: 'english', errorRef: { key: 'BACKUP_CHECK_MISSING', params: { name: 'world_nether' } } });

  async function rowWith(check: Record<string, unknown> | undefined): Promise<HTMLElement> {
    setup();
    backups = [backup('b1', check === undefined ? {} : { check })];
    render(<App />);
    return (await screen.findAllByTestId('backup-row'))[0] as HTMLElement;
  }

  it.each([
    ['Not checked', undefined, true],
    ['Not checked', checkOf(), true],
    ['Checked, fine', checkOf({ state: 'ok', at: '2025-03-03T10:00:00.000Z' }), true],
    ['Checking …', checkOf({ progress: 'running' }), false],
    ['Waiting to be checked', checkOf({ progress: 'waiting', state: 'ok' }), false],
    ['Broken: “world_nether” is missing in the backup.', BROKEN, true],
    [
      'Could not be checked: There is not enough free space on the disk (needed 200 MB, free 100 MB).',
      checkOf({ state: 'failed', error: 'x', errorRef: { key: 'DISK_FULL', params: { purpose: 'backup-check', neededMb: 200, freeMb: 100 } } }),
      true,
    ],
  ])('says "%s"', async (text, check, checkable) => {
    const row = await rowWith(check);
    expect(within(row).getByText(text)).toBeInTheDocument();
    const button = within(row).getByRole('button', { name: /^Check backup from/ });
    if (checkable) expect(button).toBeEnabled();
    else expect(button).toBeDisabled();
  });

  it('asks for a new backup and warns before restoring only when the backup is broken', async () => {
    const row = await rowWith(BROKEN);
    expect(within(row).getByText(/please make a new one/)).toBeInTheDocument();
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Restore' }));
    const dialog = await screen.findByRole('dialog', { name: 'Restore backup?' });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('This backup is broken');
    expect(within(dialog).getByRole('alert')).toHaveTextContent('“world_nether” is missing');
  });

  it('does not warn about a good backup', async () => {
    const row = await rowWith(checkOf({ state: 'ok' }));
    expect(within(row).queryByText(/please make a new one/)).not.toBeInTheDocument();
    await userEvent.setup().click(within(row).getByRole('button', { name: 'Restore' }));
    expect(within(await screen.findByRole('dialog', { name: 'Restore backup?' })).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('starts a check and shows that it runs', async () => {
    const row = await rowWith(checkOf());
    api.set('POST /api/servers/srv-1/backups/b1/verify', () => {
      backups = [backup('b1', { check: checkOf({ progress: 'running' }) })];
      return { status: 202, body: { backup: backups[0] } };
    });
    await userEvent.setup().click(within(row).getByRole('button', { name: /^Check backup from/ }));
    expect(await screen.findByText('Checking …')).toBeInTheDocument();
    expect(api.callsTo('POST /api/servers/srv-1/backups/b1/verify')).toHaveLength(1);
  });

  it('shows why a check was refused', async () => {
    const row = await rowWith(checkOf());
    api.set('POST /api/servers/srv-1/backups/b1/verify', () => ({ status: 409, body: { error: { code: 'BACKUP_CHECK_IN_PROGRESS', message: 'x' } } }));
    await userEvent.setup().click(within(row).getByRole('button', { name: /^Check backup from/ }));
    expect(await screen.findByText('This backup is already being checked.')).toBeInTheDocument();
  });

  it('has no check for a failed backup', async () => {
    setup();
    backups = [backup('b1', { status: 'failed', check: checkOf() })];
    render(<App />);
    const row = (await screen.findAllByTestId('backup-row'))[0] as HTMLElement;
    expect(within(row).queryByText('Not checked')).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /^Check/ })).not.toBeInTheDocument();
  });
});
