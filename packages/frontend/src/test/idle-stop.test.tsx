import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseIdleMinutes, RuntimeSettingsSection } from '../components/RuntimeSettings';
import { I18nProvider } from '../i18n';
import type { ServerView } from '../lib/types';
import { baseRoutes, mockApi, serverFixture } from './mockApi';

// the section is rendered on its own, without the login around it
vi.mock('../auth/AuthProvider', () => ({ useAuth: () => ({ isOwner: true }) }));

afterEach(() => {
  vi.unstubAllGlobals();
});

const renderSection = (overrides: Record<string, unknown> = {}) => {
  const raw = serverFixture(overrides);
  const server = raw as unknown as ServerView;
  const api = mockApi({
    ...baseRoutes(raw),
    'PATCH /api/servers/srv-1': (call) => ({ body: { server: { ...raw, ...(call.body as Record<string, unknown>) }, restartRequired: false } }),
  });
  render(
    <I18nProvider>
      <RuntimeSettingsSection server={server} />
    </I18nProvider>,
  );
  return { api, server };
};

describe('parseIdleMinutes', () => {
  it('accepts whole numbers from 5 to 1440 and rejects everything else', () => {
    expect(parseIdleMinutes('5')).toBe(5);
    expect(parseIdleMinutes('30')).toBe(30);
    expect(parseIdleMinutes(' 1440 ')).toBe(1440);
    expect(parseIdleMinutes('')).toBeNull();
    expect(parseIdleMinutes('4')).toBeNull();
    expect(parseIdleMinutes('1441')).toBeNull();
    expect(parseIdleMinutes('10.5')).toBeNull();
    expect(parseIdleMinutes('-5')).toBeNull();
    expect(parseIdleMinutes('abc')).toBeNull();
  });
});

describe('RuntimeSettingsSection stop when empty', () => {
  it('is off by default, validates minutes and saves changes', async () => {
    const { api } = renderSection({ idleStopMinutes: null, idleStopAvailable: true });
    const toggle = screen.getByRole('switch', { name: 'Stop when empty' });
    const save = screen.getByRole('button', { name: 'Save restarts and limits' });
    expect(toggle).toHaveAttribute('aria-checked', 'false');
    expect(save).toBeDisabled();
    expect(screen.queryByLabelText('Minutes without players')).toBeNull();

    // enable: shows input with default 30 minutes
    fireEvent.click(toggle);
    const input = screen.getByLabelText('Minutes without players');
    expect(input).toHaveValue('30');
    expect(save).toBeEnabled();

    // invalid value blocks saving
    fireEvent.change(input, { target: { value: '3' } });
    expect(screen.getByText('Please enter a whole number between 5 and 1440.')).toBeInTheDocument();
    expect(save).toBeDisabled();

    // valid value saves idleStopMinutes
    fireEvent.change(input, { target: { value: '45' } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1')[0]?.body).toEqual({ idleStopMinutes: 45 });
  });

  it('sends null when switched off', async () => {
    const { api } = renderSection({ idleStopMinutes: 20, idleStopAvailable: true });
    const toggle = screen.getByRole('switch', { name: 'Stop when empty' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Minutes without players')).toHaveValue('20');

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save restarts and limits' }));
    await waitFor(() => expect(api.callsTo('PATCH /api/servers/srv-1')).toHaveLength(1));
    expect(api.callsTo('PATCH /api/servers/srv-1')[0]?.body).toEqual({ idleStopMinutes: null });
  });

  it('shows as unavailable with a reason when the server cannot report its player count', () => {
    renderSection({ idleStopMinutes: null, idleStopAvailable: false });
    const toggle = screen.getByRole('switch', { name: 'Stop when empty' });
    expect(toggle).toBeDisabled();
    expect(screen.getByText('Not available for this server')).toBeInTheDocument();
    expect(screen.getByText('This server cannot report how many players are online, so WorldFoundry cannot tell when it is empty.')).toBeInTheDocument();
  });
});
