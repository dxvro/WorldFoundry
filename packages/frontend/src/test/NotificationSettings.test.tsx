import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import type { NotificationEvent, NotificationTargetInput, NotificationTargetUpdate, NotificationTargetView } from '../lib/types';
import { FakeSocket } from './fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from './mockApi';

const DEFAULT_EVENTS: Record<NotificationEvent, boolean> = {
  crash: true,
  crashGaveUp: true,
  backupFailed: true,
  backupCopyFailed: true,
  backupBroken: true,
  diskLow: true,
  loginBlocked: true,
  update: true,
  modUpdates: true,
  serverStarted: false,
  serverStopped: false,
  playerJoined: false,
  playerLeft: false,
};

const makeTarget = (overrides: Partial<NotificationTargetView> = {}): NotificationTargetView => ({
  id: 't1',
  name: 'Ops Discord',
  format: 'discord',
  urlHost: 'discord.com',
  urlHint: 'https://discord.com/…/…3456',
  enabled: true,
  events: { ...DEFAULT_EVENTS },
  servers: null,
  lastResult: null,
  ...overrides,
});

let api: MockApi;
let targets: NotificationTargetView[];
let failTest: boolean;

function setup(initial: NotificationTargetView[] = []): void {
  targets = [...initial];
  failTest = false;
  let seq = initial.length;
  const survival = serverFixture({ id: 'srv-1', name: 'Survival' });
  const creative = serverFixture({ id: 'srv-2', name: 'Creative' });
  api = mockApi({
    ...baseRoutes(survival),
    'GET /api/servers': () => ({ body: { servers: [survival, creative] } }),
    'GET /api/system/notifications': () => ({ body: { targets } }),
    'POST /api/system/notifications/targets': (call) => {
      if (call.url.endsWith('/test')) {
        const id = call.url.split('/').slice(-2, -1)[0] ?? '';
        const at = Date.parse('2026-06-01T12:00:00Z');
        if (failTest) {
          targets = targets.map((entry) => (entry.id === id ? { ...entry, lastResult: { at, ok: false, error: 'The webhook answered with status 500.' } } : entry));
          return { status: 502, body: { error: { code: 'NOTIFY_FAILED', message: 'The webhook answered with status 500.', params: { status: 500 } } } };
        }
        const lastResult = { at, ok: true, error: null };
        targets = targets.map((entry) => (entry.id === id ? { ...entry, lastResult } : entry));
        return { body: { sent: true, lastResult } };
      }
      const input = call.body as NotificationTargetInput;
      seq += 1;
      const host = new URL(input.url).host;
      const created = makeTarget({
        id: `t${seq}`,
        name: input.name,
        format: input.format ?? 'discord',
        urlHost: host,
        urlHint: `https://${host}/…`,
        enabled: input.enabled ?? true,
        events: { ...DEFAULT_EVENTS, ...input.events },
        servers: input.servers ?? null,
      });
      targets = [...targets, created];
      return { status: 201, body: { target: created } };
    },
    'PATCH /api/system/notifications/targets/': (call) => {
      const id = call.url.split('/').pop() ?? '';
      const patch = call.body as NotificationTargetUpdate;
      const current = targets.find((entry) => entry.id === id);
      if (current === undefined) return { status: 404, body: { error: { code: 'NOTIFY_TARGET_NOT_FOUND', message: 'Not found' } } };
      const host = patch.url === undefined ? current.urlHost : new URL(patch.url).host;
      const updated: NotificationTargetView = {
        ...current,
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.format === undefined ? {} : { format: patch.format }),
        ...(patch.url === undefined ? {} : { urlHost: host, urlHint: `https://${host}/…new` }),
        ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
        ...(patch.events === undefined ? {} : { events: { ...current.events, ...patch.events } }),
        ...(patch.servers === undefined ? {} : { servers: patch.servers }),
      };
      targets = targets.map((entry) => (entry.id === id ? updated : entry));
      return { body: { target: updated } };
    },
    'DELETE /api/system/notifications/targets/': (call) => {
      const id = call.url.split('/').pop() ?? '';
      targets = targets.filter((entry) => entry.id !== id);
      return new Response(null, { status: 204 });
    },
  });
}

async function openSection(): Promise<HTMLElement> {
  window.history.replaceState(null, '', '/system/backups');
  render(<App />);
  await waitFor(() => expect(FakeSocket.instances.length).toBeGreaterThan(0));
  act(() => FakeSocket.last.open());
  const heading = await screen.findByRole('heading', { name: 'Notifications' });
  return heading.closest('section') as HTMLElement;
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('NotificationsSection', () => {
  it('adds a target with checkboxes and server filter, never shows the full URL, and keeps the URL when edited without one', async () => {
    setup([]);
    const user = userEvent.setup();
    const section = await openSection();
    const panel = within(section);

    expect(await panel.findByText('No notification targets configured yet.')).toBeInTheDocument();
    await user.click(panel.getByRole('button', { name: 'Add target' }));

    const dialog = await screen.findByRole('dialog');
    const modal = within(dialog);
    await user.type(modal.getByLabelText('Name'), 'Survival Chat');
    await user.selectOptions(modal.getByLabelText('Format'), 'ntfy');
    await user.type(modal.getByLabelText('Webhook address'), 'https://ntfy.example/very-secret-topic');

    // optional events are checkboxes, off by default
    const startedBox = modal.getByRole('checkbox', { name: 'A server started (online)' });
    const joinedBox = modal.getByRole('checkbox', { name: 'A player joined' });
    expect(startedBox).not.toBeChecked();
    expect(joinedBox).not.toBeChecked();
    await user.click(startedBox);
    await user.click(joinedBox);

    // restrict to Survival server
    await user.click(modal.getByRole('radio', { name: 'Only these servers:' }));
    await user.click(await modal.findByRole('checkbox', { name: 'Survival' }));

    await user.click(modal.getByRole('button', { name: 'Add target' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const postCalls = api.callsTo('POST /api/system/notifications/targets');
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0]?.body).toMatchObject({
      name: 'Survival Chat',
      format: 'ntfy',
      url: 'https://ntfy.example/very-secret-topic',
      enabled: true,
      servers: ['srv-1'],
      events: expect.objectContaining({ serverStarted: true, playerJoined: true, playerLeft: false }),
    });

    // list shows masked hint, never the secret path
    expect(panel.getByText('Survival Chat')).toBeInTheDocument();
    expect(panel.getByText('https://ntfy.example/…')).toBeInTheDocument();
    expect(panel.queryByText(/very-secret-topic/)).not.toBeInTheDocument();

    // edit without typing a new URL -> PATCH omits url
    await user.click(panel.getByRole('button', { name: 'Edit Survival Chat' }));
    const editDialog = await screen.findByRole('dialog');
    const editModal = within(editDialog);
    expect(editModal.getByLabelText('New webhook address')).toHaveValue('');
    const nameInput = editModal.getByLabelText('Name');
    await user.clear(nameInput);
    await user.type(nameInput, 'Survival Alerts');
    await user.click(editModal.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const patchCalls = api.callsTo('PATCH /api/system/notifications/targets/');
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]?.body).toEqual({ name: 'Survival Alerts' });
    expect(panel.getByText('Survival Alerts')).toBeInTheDocument();
  });

  it('toggles enabled, sends per-target tests showing last result, and confirms removal', async () => {
    setup([makeTarget()]);
    const user = userEvent.setup();
    const section = await openSection();
    const panel = within(section);

    expect(await panel.findByText('Ops Discord')).toBeInTheDocument();
    expect(panel.getByText('No deliveries yet')).toBeInTheDocument();

    // toggle enabled switch
    const toggle = panel.getByRole('switch', { name: 'Enable or disable Ops Discord' });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await waitFor(() => expect(api.callsTo('PATCH /api/system/notifications/targets/')[0]?.body).toEqual({ enabled: false }));
    expect(panel.getByRole('switch', { name: 'Enable or disable Ops Discord' })).not.toBeChecked();

    // send test message (success) -> updates last result
    await user.click(panel.getByRole('button', { name: 'Send a test message to Ops Discord' }));
    expect(await panel.findByText('Test message sent to "Ops Discord".')).toBeInTheDocument();
    expect(panel.getByText(/Last delivery succeeded/)).toBeInTheDocument();

    // send test message (failure) -> shows error and updates failed lastResult
    failTest = true;
    await user.click(panel.getByRole('button', { name: 'Send a test message to Ops Discord' }));
    expect(await panel.findByText(/Last delivery failed/)).toBeInTheDocument();

    // remove requires confirmation dialog
    await user.click(panel.getByRole('button', { name: 'Remove Ops Discord' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(within(confirmDialog).getByText('Remove notification target "Ops Discord"?')).toBeInTheDocument();
    expect(api.callsTo('DELETE /api/system/notifications/targets/')).toHaveLength(0);
    await user.click(within(confirmDialog).getByRole('button', { name: 'Remove target' }));
    await waitFor(() => expect(api.callsTo('DELETE /api/system/notifications/targets/')).toHaveLength(1));
    expect(await panel.findByText('No notification targets configured yet.')).toBeInTheDocument();
  });

  it('disables adding more targets once 10 targets exist', async () => {
    const ten = Array.from({ length: 10 }, (_, index) => makeTarget({ id: `t${index + 1}`, name: `Target ${index + 1}` }));
    setup(ten);
    const section = await openSection();
    const panel = within(section);

    expect(await panel.findByText('Target 10')).toBeInTheDocument();
    expect(panel.getByRole('button', { name: 'Add target' })).toBeDisabled();
  });
});
