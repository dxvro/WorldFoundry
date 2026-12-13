import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import type { LogFileInfo, LogFileText, ServerView } from '../../lib/types';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, serverFixture, type MockApi } from '../../test/mockApi';

const at = (minute: number): number => Date.UTC(2026, 0, 1, 12, minute);
const latest: LogFileInfo = { id: 'L'.repeat(24), name: 'logs/latest.log', kind: 'log', sizeBytes: 2048, modifiedAt: at(5), compressed: false };
const crash: LogFileInfo = { id: 'C'.repeat(24), name: 'crash-reports/crash-1.txt', kind: 'crash', sizeBytes: 100, modifiedAt: at(4), compressed: false };
const oldCrash: LogFileInfo = { ...crash, id: 'O'.repeat(24), name: 'crash-reports/crash-0.txt', modifiedAt: at(1) };

function setup(files: LogFileInfo[], texts: Record<string, Partial<LogFileText>> = {}, server = serverFixture()): MockApi {
  return mockApi({
    ...baseRoutes(server),
    'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
    'GET /api/servers/srv-1/backups': () => ({ body: { backups: [], schedule: null } }),
    'GET /api/servers/srv-1/logs': (call) => {
      const id = /\/logs\/([^/?]+)/.exec(call.url)?.[1];
      if (id === undefined) return { body: { files } };
      return { body: { file: files.find((file) => file.id === id), text: '', truncated: false, ...texts[id] } };
    },
  });
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/console');
});
afterEach(() => vi.unstubAllGlobals());

describe('log files', () => {
  it('lists the files, filters crash reports and keeps the console mounted', async () => {
    setup([latest, crash]);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Log files' }));
    const list = await screen.findByRole('list', { name: 'Log files and crash reports' });
    expect(within(list).getAllByRole('button')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Crash reports' }));
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).getByRole('button')).toHaveTextContent(/Crash report/);
    expect(FakeSocket.instances.filter((socket) => socket.url.includes('/console'))).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Live console' }));
    expect(screen.getByRole('log')).toBeVisible();
    expect(FakeSocket.instances.filter((socket) => socket.url.includes('/console'))).toHaveLength(1);
  });

  it('shows a file as text, searches in it and steps through the matches', async () => {
    setup([latest], { [latest.id]: { text: 'one error\n<b>two</b> Error\nthree', truncated: true } });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Log files' }));
    await user.click(await screen.findByRole('button', { name: /latest\.log/ }));
    const content = await screen.findByLabelText('Content of logs/latest.log');
    // markup in a log stays text
    expect(content).toHaveTextContent('<b>two</b>');
    expect(content.querySelector('b')).toBeNull();
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', `/api/servers/srv-1/logs/${latest.id}/download`);

    await user.type(screen.getByRole('searchbox', { name: 'Search in this file' }), 'error');
    expect(await screen.findByText('1 of 2')).toBeInTheDocument();
    expect(content.querySelectorAll('mark')).toHaveLength(2);
    await user.keyboard('{Enter}');
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
    expect(content.querySelector('[data-current]')).toHaveTextContent('Error');
    await user.keyboard('{Enter}');
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(screen.getByText('2 of 2')).toBeInTheDocument();
  });

  it('loads a larger part on request', async () => {
    const api = setup([latest], { [latest.id]: { text: 'end', truncated: true } });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Log files' }));
    await user.click(await screen.findByRole('button', { name: /latest\.log/ }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(api.calls.some((call) => call.url.includes('tailKb=2048'))).toBe(true));
  });

  it('links from a crash to the report that was written since the start, not to an older one', async () => {
    const { status } = serverFixture() as ServerView;
    // the list of servers was loaded before this start, so only the status knows it
    const crashed = (startedAt: number): ReturnType<typeof serverFixture> => serverFixture({ lastStartedAt: new Date(at(0)).toISOString(), status: { ...status, state: 'crashed', exitCode: 1, startedAt } });
    setup([crash, oldCrash], { [crash.id]: { text: 'the cause' } }, crashed(at(3)));
    window.history.replaceState(null, '', '/servers/srv-1');
    const user = userEvent.setup();
    const first = render(<App />);
    await user.click(await screen.findByRole('link', { name: 'Open the crash report' }));
    expect(await screen.findByLabelText('Content of crash-reports/crash-1.txt')).toHaveTextContent('the cause');
    first.unmount();

    const api = setup([oldCrash], {}, crashed(at(3)));
    window.history.replaceState(null, '', '/servers/srv-1');
    render(<App />);
    await waitFor(() => expect(api.calls.some((call) => call.url.endsWith('/logs'))).toBe(true));
    expect(await screen.findByRole('region', { name: 'Crash details' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open the crash report' })).toBeNull();
  });
});
