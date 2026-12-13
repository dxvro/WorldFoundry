import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider } from '../auth/AuthProvider';
import { I18nProvider } from '../i18n';
import { RouterProvider } from '../lib/router';
import type { ModpackUpdateJob, ModpackUpdatePreview, RuntimeStatus, ServerModpackVersionsResponse, ServerView } from '../lib/types';
import { LiveProvider } from '../live/LiveProvider';
import { VersionChangeSection } from '../pages/server/VersionChangeSection';
import { baseRoutes, mockApi, offline, serverFixture } from './mockApi';

class FakeWebSocket {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  send(): void {
    // no-op
  }
  close(): void {
    this.readyState = 3;
  }
}

beforeEach(() => {
  vi.stubGlobal('WebSocket', FakeWebSocket);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const packServer = (overrides: Record<string, unknown> = {}): ServerView =>
  serverFixture({
    id: 'srv-pack',
    name: 'Cobble',
    loader: 'fabric',
    mcVersion: '1.20.4',
    loaderVersion: '0.16.14',
    modpack: {
      projectId: 'PACK',
      versionId: 'v1',
      title: 'Cobble Pack',
      versionNumber: '1.0.0',
      iconUrl: 'https://cdn.modrinth.com/data/PACK/icon.png',
    },
    ...overrides,
  }) as unknown as ServerView;

const versionsPayload = (overrides: Partial<ServerModpackVersionsResponse> = {}): ServerModpackVersionsResponse => ({
  modpack: {
    projectId: 'PACK',
    versionId: 'v1',
    title: 'Cobble Pack',
    versionNumber: '1.0.0',
    iconUrl: 'https://cdn.modrinth.com/data/PACK/icon.png',
  },
  installedVersionId: 'v1',
  versions: [
    {
      id: 'v2',
      name: 'Cobble Pack 2.0.0',
      versionNumber: '2.0.0',
      versionType: 'release',
      datePublished: '2024-02-01T00:00:00Z',
      gameVersions: ['1.21.1'],
      loaders: ['fabric'],
      supported: true,
    },
    {
      id: 'v2b',
      name: 'Cobble Pack 2.1.0-beta',
      versionNumber: '2.1.0-beta',
      versionType: 'beta',
      datePublished: '2024-03-01T00:00:00Z',
      gameVersions: ['1.21.1'],
      loaders: ['fabric'],
      supported: true,
    },
    {
      id: 'v1',
      name: 'Cobble Pack 1.0.0',
      versionNumber: '1.0.0',
      versionType: 'release',
      datePublished: '2024-01-01T00:00:00Z',
      gameVersions: ['1.20.4'],
      loaders: ['fabric'],
      supported: true,
    },
  ],
  hasNewer: true,
  latestVersion: {
    id: 'v2',
    name: 'Cobble Pack 2.0.0',
    versionNumber: '2.0.0',
    versionType: 'release',
    datePublished: '2024-02-01T00:00:00Z',
    gameVersions: ['1.21.1'],
    loaders: ['fabric'],
    supported: true,
  },
  ...overrides,
});

const previewPayload = (overrides: Partial<ModpackUpdatePreview> = {}): ModpackUpdatePreview => ({
  projectId: 'PACK',
  title: 'Cobble Pack',
  fromVersionId: 'v1',
  fromVersionNumber: '1.0.0',
  toVersionId: 'v2',
  toVersionNumber: '2.0.0',
  currentMcVersion: '1.20.4',
  targetMcVersion: '1.21.1',
  currentLoader: 'fabric',
  targetLoader: 'fabric',
  currentLoaderVersion: '0.16.14',
  targetLoaderVersion: '0.16.14',
  loaderChanged: true,
  worldVersion: '1.20.4',
  worldOrder: 'older',
  modsAdded: [{ name: 'Sodium', fileName: 'sodium-0.6.jar', oldFileName: null, disabled: false }],
  modsUpdated: [{ name: 'Lithium', fileName: 'lithium-0.13.jar', oldFileName: 'lithium-0.12.jar', disabled: true }],
  modsRemoved: [{ name: 'OldMod', fileName: 'oldmod-1.0.jar', oldFileName: null, disabled: false }],
  modsSkippedRemovedByUser: [{ name: 'SkippedMod', fileName: 'skipped-2.0.jar', oldFileName: 'skipped-1.0.jar', disabled: false }],
  filesToReplace: 2,
  filesToAdd: 1,
  filesToRemove: 0,
  keptUserFiles: [{ path: 'config/pack.toml', writesNew: true }],
  rebuiltManifest: false,
  ...overrides,
});

function renderSection(server: ServerView, status: RuntimeStatus = offline as unknown as RuntimeStatus): void {
  render(
    <I18nProvider>
      <AuthProvider>
        <RouterProvider>
          <LiveProvider>
            <VersionChangeSection server={server} status={status} />
          </LiveProvider>
        </RouterProvider>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('VersionChangeSection for modpack servers', () => {
  it('shows pack details, newer version badge, preview diff, and update result with .new files', async () => {
    const server = packServer();
    let jobCalls = 0;
    const runningJob: ModpackUpdateJob = {
      serverId: server.id,
      status: 'running',
      phase: 'download',
      progress: { done: 2, total: 4 },
      result: null,
      error: null,
      errorRef: null,
      rolledBack: false,
    };
    const doneJob: ModpackUpdateJob = {
      serverId: server.id,
      status: 'done',
      phase: 'install',
      progress: null,
      result: {
        serverId: server.id,
        fromVersionId: 'v1',
        fromVersionNumber: '1.0.0',
        toVersionId: 'v2',
        toVersionNumber: '2.0.0',
        loaderChanged: true,
        safetyBackupId: 'b-1',
        modsAdded: [{ name: 'Sodium', fileName: 'sodium-0.6.jar', oldFileName: null, disabled: false }],
        modsUpdated: [{ name: 'Lithium', fileName: 'lithium-0.13.jar', oldFileName: 'lithium-0.12.jar', disabled: true }],
        modsRemoved: [],
        modsSkippedRemovedByUser: [],
        keptUserFiles: ['config/pack.toml'],
        newFiles: ['config/pack.toml.new'],
        warnings: [],
        warningRefs: [],
      },
      error: null,
      errorRef: null,
      rolledBack: false,
    };

    const api = mockApi({
      ...baseRoutes(server as unknown as Record<string, unknown>),
      [`GET /api/servers/${server.id}/modpack/versions`]: () => ({ body: versionsPayload() }),
      [`GET /api/servers/${server.id}/modpack/job`]: () => {
        jobCalls++;
        if (jobCalls === 1) return { body: { job: null } };
        return { body: { job: doneJob } };
      },
      [`POST /api/servers/${server.id}/modpack/preview`]: () => ({ body: { preview: previewPayload() } }),
      [`POST /api/servers/${server.id}/modpack/update`]: () => ({ status: 202, body: { job: runningJob } }),
    });

    const user = userEvent.setup();
    renderSection(server);

    expect(await screen.findByText('Cobble Pack')).toBeInTheDocument();
    expect(await screen.findByText('Newer version')).toBeInTheDocument();
    expect(screen.getByText(/Installed version: 1\.0\.0/)).toBeInTheDocument();

    const select = await screen.findByLabelText('Target version');
    expect(select).toHaveValue('v2');
    expect(screen.getByRole('option', { name: /2\.0\.0 \(release\)/ })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /2\.1\.0-beta \(beta\)/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Check update' }));

    expect(await screen.findByText(/Fabric 0\.16\.14 · 1\.20\.4 → Fabric 0\.16\.14 · 1\.21\.1/)).toBeInTheDocument();
    expect(screen.getByText('Sodium')).toBeInTheDocument();
    expect(screen.getByText('Lithium')).toBeInTheDocument();
    expect(screen.getByText(/stays disabled/)).toBeInTheDocument();
    expect(screen.getByText('OldMod')).toBeInTheDocument();
    expect(screen.getByText('SkippedMod')).toBeInTheDocument();
    expect(screen.getByText('config/pack.toml')).toBeInTheDocument();
    expect(screen.getByText(/writes config\/pack\.toml\.new/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Update to 2.0.0' }));
    expect(api.callsTo(`POST /api/servers/${server.id}/modpack/update`)).toHaveLength(1);
    expect(await screen.findByText(/Downloading pack files \(2 of 4\)/)).toBeInTheDocument();

    // Poll picks up completion and lists the .new files
    expect(await screen.findByText('Modpack updated', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('config/pack.toml.new')).toBeInTheDocument();
  });

  it('blocks update when preview reports a world downgrade', async () => {
    const server = packServer({ mcVersion: '1.21.1' });
    mockApi({
      ...baseRoutes(server as unknown as Record<string, unknown>),
      [`GET /api/servers/${server.id}/modpack/versions`]: () => ({ body: versionsPayload({ hasNewer: false, latestVersion: null }) }),
      [`GET /api/servers/${server.id}/modpack/job`]: () => ({ body: { job: null } }),
      [`POST /api/servers/${server.id}/modpack/preview`]: () => ({
        body: { preview: previewPayload({ worldVersion: '1.21.1', targetMcVersion: '1.20.4', worldOrder: 'newer' }) },
      }),
    });

    const user = userEvent.setup();
    renderSection(server);

    await screen.findByLabelText('Target version');
    expect(screen.queryByText('Newer version')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Check update' }));

    expect(await screen.findByText('Not possible: this would be a downgrade')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Update to/ })).not.toBeInTheDocument();
  });

  it('shows a rollback error notice when an update fails and rolls back', async () => {
    const server = packServer();
    let jobCalls = 0;
    const runningJob: ModpackUpdateJob = {
      serverId: server.id,
      status: 'running',
      phase: 'apply',
      progress: null,
      result: null,
      error: null,
      errorRef: null,
      rolledBack: false,
    };
    const failedJob: ModpackUpdateJob = {
      serverId: server.id,
      status: 'failed',
      phase: 'install',
      progress: null,
      result: null,
      error: 'The modpack update failed and was rolled back to the previous state: Installer failed.',
      errorRef: null,
      rolledBack: true,
    };

    mockApi({
      ...baseRoutes(server as unknown as Record<string, unknown>),
      [`GET /api/servers/${server.id}/modpack/versions`]: () => ({ body: versionsPayload() }),
      [`GET /api/servers/${server.id}/modpack/job`]: () => {
        jobCalls++;
        if (jobCalls === 1) return { body: { job: null } };
        return { body: { job: failedJob } };
      },
      [`POST /api/servers/${server.id}/modpack/preview`]: () => ({ body: { preview: previewPayload() } }),
      [`POST /api/servers/${server.id}/modpack/update`]: () => ({ status: 202, body: { job: runningJob } }),
    });

    const user = userEvent.setup();
    renderSection(server);

    await screen.findByLabelText('Target version');
    await user.click(screen.getByRole('button', { name: 'Check update' }));
    await user.click(await screen.findByRole('button', { name: 'Update to 2.0.0' }));

    expect(await screen.findByText('The modpack update failed and was rolled back', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText(/Installer failed/)).toBeInTheDocument();
  });
});
