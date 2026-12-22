import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '../auth/AuthProvider';
import { en, errorMessage } from '../i18n';
import { ApiError } from '../lib/api';
import type { ServerView } from '../lib/types';
import { mockApi, serverFixture, systemFixture, type MockApi } from '../test/mockApi';
import { RuntimeSettingsSection } from './RuntimeSettings';

const ownerStatus = { authRequired: true, authenticated: true, credential: 'password', role: 'owner', name: null, servers: null };
const operatorStatus = { authRequired: true, authenticated: true, credential: 'password', role: 'operator', name: 'Ann', servers: ['srv-1'] };

function WhenReady({ children }: { children: ReactNode }): ReactNode {
  const { phase } = useAuth();
  return phase === 'ready' ? children : null;
}

function renderSection(role: 'owner' | 'operator', serverOverrides: Record<string, unknown> = {}): MockApi {
  const server = serverFixture({ id: 'srv-1', memoryLimitMb: 4096, cpuLimitPercent: 200, ...serverOverrides }) as unknown as ServerView;
  const api = mockApi({
    'GET /api/auth/status': () => ({ body: role === 'owner' ? ownerStatus : operatorStatus }),
    'GET /api/system': () => ({ body: systemFixture() }),
    'PATCH /api/servers/srv-1': (call) => ({ body: { server: { ...server, ...(call.body as Record<string, unknown>) }, restartRequired: false } }),
  });
  render(
    <AuthProvider>
      <WhenReady>
        <RuntimeSettingsSection server={server} />
      </WhenReady>
    </AuthProvider>,
  );
  return api;
}

afterEach(() => vi.unstubAllGlobals());

describe('RuntimeSettingsSection', () => {
  it('hides memory and CPU limits for an operator and never sends them when saving', async () => {
    const api = renderSection('operator');
    const user = userEvent.setup();

    const restartToggle = await screen.findByRole('switch', { name: 'Start again after a crash' });
    expect(screen.queryByLabelText('Memory limit (MB)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('CPU limit (%)')).not.toBeInTheDocument();

    await user.click(restartToggle);
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));

    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1')[0]?.body).toEqual({ restartOnCrash: false });
  });

  it('lets the owner view and update memory and CPU limits', async () => {
    const api = renderSection('owner', { memoryLimitMb: null, cpuLimitPercent: null });
    const user = userEvent.setup();

    const memory = await screen.findByLabelText('Memory limit (MB)');
    const cpu = screen.getByLabelText('CPU limit (%)');
    await user.type(memory, '4096');
    await user.type(cpu, '200');
    await user.click(screen.getByRole('button', { name: 'Save restarts and limits' }));

    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1')[0]?.body).toEqual({ memoryLimitMb: 4096, cpuLimitPercent: 200 });
  });

  it('translates OWNER_ONLY_LIMITS in errorMessage', () => {
    expect(errorMessage(new ApiError(403, 'OWNER_ONLY_LIMITS', 'fallback'), en)).toBe(
      'Only the owner of WorldFoundry can change the memory and CPU limits of a server.',
    );
  });
});
