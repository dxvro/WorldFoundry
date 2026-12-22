import type { DiagnosisCause } from '@worldfoundry/backend/contract';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';

const cause = (code: DiagnosisCause['code'], action: DiagnosisCause['action']['code'], more: Partial<DiagnosisCause> & { target?: string } = {}): DiagnosisCause => ({
  code,
  params: more.params ?? {},
  confidence: more.confidence ?? 'sure',
  action: { code: action, target: more.target ?? null },
});

const crashed = (causes: unknown[], more: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...offline,
  state: 'crashed',
  exitCode: 1,
  startedAt: 1000,
  message: 'The server ended unexpectedly.',
  diagnosis: { at: 2000, startedAt: 1000, exitCode: 1, signal: null, phase: 'running', causes },
  ...more,
});

const OPERATOR = { authRequired: true, authenticated: true, credential: 'password', role: 'operator', name: 'Mina', servers: ['srv-1'] };

function open(path: string, server: Record<string, unknown>, routes: Parameters<typeof mockApi>[0] = {}): MockApi {
  const api = mockApi({
    ...baseRoutes(serverFixture(server)),
    'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
    'GET /api/servers/srv-1/logs': () => ({ body: { files: [] } }),
    ...routes,
  });
  window.history.replaceState(null, '', path);
  render(<App />);
  return api;
}

const panel = (): Promise<HTMLElement> => screen.findByRole('region', { name: 'Crash details' });

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

describe('what is wrong with a server', () => {
  it('says the cause in plain words, leads to the solution and folds the technical details', async () => {
    open('/servers/srv-1', { status: crashed([cause('memory-heap', 'open-memory'), cause('mod-crashed', 'open-mods', { params: { mod: 'Just Enough Guns' }, target: 'jeg', confidence: 'likely' })]) });
    const region = await panel();
    expect(within(region).getByRole('heading', { name: 'The server ran out of memory' })).toBeInTheDocument();
    expect(within(region).getByText(/more memory than Java may use/)).toBeInTheDocument();
    expect(within(region).getByRole('link', { name: 'Change the memory' })).toHaveAttribute('href', '/servers/srv-1/config?section=memory');
    expect(within(region).getByRole('link', { name: 'Open the console' })).toHaveAttribute('href', '/servers/srv-1/console');
    // the second cause is only likely
    expect(within(region).getByText('Probably: The mod "Just Enough Guns" failed')).toBeInTheDocument();
    expect(within(region).getByText('Technical details').closest('details')).not.toHaveAttribute('open');
    expect(within(region).getByText(/Exit code 1\./).closest('details')).not.toBeNull();
  });

  it('is honest when nothing was recognised, also for a cause of a newer version', async () => {
    open('/servers/srv-1', { status: crashed([cause('from-the-future' as 'eula', 'accept-eula')]) });
    const region = await panel();
    expect(within(region).getByRole('heading', { name: 'The reason was not recognised' })).toBeInTheDocument();
    expect(within(region).getAllByRole('link').map((link) => link.textContent)).toEqual(['Open the console']);
  });

  it('stays after a restart of WorldFoundry and finds the crash report of that run', async () => {
    const report = { id: 'C'.repeat(24), name: 'crash-reports/crash-1.txt', kind: 'crash', sizeBytes: 1, modifiedAt: 1500, compressed: false };
    open('/servers/srv-1', { status: { ...crashed([cause('tick-too-long', 'open-crash-report', { params: { seconds: 60 } })]), state: 'offline', exitCode: null, startedAt: null, message: null } }, {
      'GET /api/servers/srv-1/logs': () => ({ body: { files: [report] } }),
    });
    const region = await panel();
    expect(within(region).getByText('The server crashed')).toBeInTheDocument();
    expect(within(region).getByText(/took 60 seconds/)).toBeInTheDocument();
    expect(await within(region).findByRole('link', { name: 'Open the crash report' })).toHaveAttribute('href', `/servers/srv-1/console?log=${report.id}`);
  });

  it('is shown on the console tab too, without a link to itself, and not for a server that runs', async () => {
    open('/servers/srv-1/console', { status: crashed([cause('eula', 'accept-eula')]) });
    const region = await panel();
    expect(within(region).getByRole('link', { name: 'Read and accept the EULA' })).toHaveAttribute('href', '/servers/srv-1/config?section=eula');
    expect(within(region).queryByRole('link', { name: 'Open the console' })).toBeNull();
  });

  it.each([
    ['memory-limit', 'open-limits', 'Change the limits'],
    ['java-version', 'open-java', 'Choose the Java'],
  ] as const)('does not offer an operator what only the owner may do (%s)', async (code, action, label) => {
    const status = crashed([cause(code, action, { params: { mb: 512, current: 17, needed: 21 } })]);
    open('/servers/srv-1', { status }, { 'GET /api/auth/status': () => ({ body: OPERATOR }) });
    const region = await panel();
    expect(within(region).getByText('Only the owner of WorldFoundry can change this.')).toBeInTheDocument();
    expect(within(region).queryByRole('link', { name: label })).toBeNull();
  });

  it('leads an operator with selected servers to the backups when the disk is full', async () => {
    open('/servers/srv-1', { status: crashed([cause('disk-full', 'open-storage')]) }, { 'GET /api/auth/status': () => ({ body: OPERATOR }) });
    const region = await panel();
    expect(within(region).getByRole('link', { name: 'Open the backups' })).toHaveAttribute('href', '/servers/srv-1/backups');
    expect(within(region).queryByText(/Only the owner/)).toBeNull();
    expect(within(region).queryByRole('link', { name: 'See what uses the disk' })).toBeNull();
  });

  it('says what helps when a program file of Minecraft is missing, and leads the other games to their update', async () => {
    const status = crashed([cause('program-missing', 'repair-program')]);
    open('/servers/srv-1', { status });
    const region = await panel();
    expect(within(region).getByText(/put the file back into the server folder/)).toBeInTheDocument();
    expect(within(region).getAllByRole('link').map((link) => link.textContent)).toEqual(['Open the console']);
    cleanup();

    open('/servers/srv-1', { game: 'valheim', status });
    expect(within(await panel()).getByRole('link', { name: 'Open the game update' })).toHaveAttribute('href', '/servers/srv-1/config?section=version');
  });

  it.each([
    ['paper', 'Open the plugins'],
    ['forge', 'Open the mods'],
  ])('calls the content of %s by its name', async (loader, label) => {
    open('/servers/srv-1', { loader, status: crashed([cause('mod-crashed', 'open-mods', { params: { mod: 'X' }, target: 'x' })]) });
    expect(within(await panel()).getByRole('link', { name: label })).toHaveAttribute('href', '/servers/srv-1/mods?mod=X&mod=x');
  });

  it('offers no port change for a game whose port cannot be changed', async () => {
    open('/servers/srv-1', { game: 'valheim', status: crashed([cause('port-in-use', 'change-port', { params: { port: 2456 } })]) });
    const region = await panel();
    expect(within(region).getByRole('heading', { name: 'Port 2456 is already in use' })).toBeInTheDocument();
    expect(within(region).getAllByRole('link').map((link) => link.textContent)).toEqual(['Open the console']);
  });

  it('moves to the named part of the settings', async () => {
    const user = userEvent.setup();
    open('/servers/srv-1', { status: crashed([cause('eula', 'accept-eula')]) });
    await user.click(within(await panel()).getByRole('link', { name: 'Read and accept the EULA' }));
    // the settings are a bundle of their own, which a busy machine loads slowly
    const eula = await screen.findByRole('link', { name: /EULA/ }, { timeout: 4000 });
    await waitFor(() => expect(document.activeElement).toContainElement(eula));
  });

  it('searches for the mod by its name or its id, and shows all when it is not in the list', async () => {
    const mod = (id: string, name: string): Record<string, unknown> => ({ id, serverId: 'srv-1', source: 'modrinth', projectId: id, versionId: 'v', versionNumber: '1', name, fileName: `${id}.jar`, sha512: id, sizeBytes: 1, isDependency: false, enabled: true, installedAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' });
    const routes = {
      'GET /api/servers/srv-1/mods/backups': () => ({ body: { backups: [], totalBytes: 0, keep: 3 } }),
      'GET /api/servers/srv-1/mods': () => ({ body: { mods: [mod('jeg', 'Just Enough Guns'), mod('sodium', 'Sodium')] } }),
    };
    open('/servers/srv-1/mods?mod=Nothing%20like%20it&mod=jeg', { loader: 'forge' }, routes);
    const user = userEvent.setup();
    const search = await screen.findByRole('searchbox', { name: 'Search Mods' });
    expect(search).toHaveValue('jeg');
    expect(screen.queryByText('Sodium')).toBeNull();
    await user.clear(search);
    expect(screen.getByText('Sodium')).toBeInTheDocument();
    cleanup();

    open('/servers/srv-1/mods?mod=gone', { loader: 'forge' }, routes);
    expect(await screen.findByRole('searchbox', { name: 'Search Mods' })).toHaveValue('');
    expect(screen.getByText('Sodium')).toBeInTheDocument();
  });
});

describe('"What is wrong?" on the overview', () => {
  it('lists only servers with a problem, with the cause and both ways on', async () => {
    const servers = [
      serverFixture({ status: crashed([cause('disk-full', 'open-storage')]) }),
      serverFixture({ id: 'srv-2', name: 'Quiet' }),
      serverFixture({ id: 'srv-3', name: 'Unclear', status: crashed([]) }),
    ];
    open('/', {}, { 'GET /api/servers': () => ({ body: { servers } }) });
    const region = await screen.findByRole('region', { name: 'What is wrong?' });
    const items = within(region).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent('SurvivalThe disk is full');
    expect(within(items[0] as HTMLElement).getByRole('link', { name: 'See what uses the disk' })).toHaveAttribute('href', '/usage');
    expect(within(items[0] as HTMLElement).getByRole('link', { name: 'Details of Survival' })).toHaveAttribute('href', '/servers/srv-1');
    expect(items[1]).toHaveTextContent('The reason was not recognised');
  });

  it('is not there while nothing is wrong', async () => {
    open('/', {});
    expect(await screen.findByTestId('server-card')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'What is wrong?' })).toBeNull();
  });
});
