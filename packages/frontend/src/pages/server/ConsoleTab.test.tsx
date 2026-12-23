import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { consoleDownloadFileName, formatConsolePlainText, stripAnsiAndControl } from '../../console/export';
import { formatClock } from '../../lib/format';
import { FakeSocket, line } from '../../test/fakes';
import { baseRoutes, mockApi, serverFixture } from '../../test/mockApi';

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');

const consoleSocket = (): FakeSocket => {
  const socket = FakeSocket.instances.find((entry) => entry.url.includes('/console'));
  if (socket === undefined) throw new Error('no console socket');
  return socket;
};

// the console connects a moment after it is shown
const consoleConnected = (): Promise<FakeSocket> => waitFor(consoleSocket);

// jsdom's Blob has neither text() nor stream()
const readBlob = (blob: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error('unreadable blob'));
    reader.readAsText(blob);
  });

function stubObjectUrls(urlValue: string): { createObjectURL: ReturnType<typeof vi.fn<(blob: Blob) => string>>; revokeObjectURL: ReturnType<typeof vi.fn<(url: string) => void>> } {
  const createObjectURL = vi.fn<(blob: Blob) => string>(() => urlValue);
  const revokeObjectURL = vi.fn<(url: string) => void>();
  Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true, writable: true });
  Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true, writable: true });
  return { createObjectURL, revokeObjectURL };
}

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
  window.history.replaceState(null, '', '/servers/srv-1/console');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard');
  else Object.defineProperty(navigator, 'clipboard', originalClipboard);
  if (originalCreateObjectURL === undefined) Reflect.deleteProperty(URL, 'createObjectURL');
  else Object.defineProperty(URL, 'createObjectURL', originalCreateObjectURL);
  if (originalRevokeObjectURL === undefined) Reflect.deleteProperty(URL, 'revokeObjectURL');
  else Object.defineProperty(URL, 'revokeObjectURL', originalRevokeObjectURL);
});

describe('console export helpers', () => {
  it('strips ANSI escape sequences and control characters while keeping tabs', () => {
    expect(stripAnsiAndControl('\u001b[31mError\u001b[0m: \u0007bad\u0000\r\tstack')).toBe('Error: bad\tstack');
    expect(stripAnsiAndControl('\u001b]0;Window Title\u0007[INFO] Done')).toBe('[INFO] Done');
  });

  it('formats timestamps and stripped text cleanly, including 2000 lines', () => {
    const t0 = Date.UTC(2026, 4, 3, 12, 0, 0);
    const rows = Array.from({ length: 2000 }, (_, index) => ({
      seq: index + 1,
      time: t0 + Math.floor(index / 10) * 1000,
      stream: 'stdout' as const,
      text: `\u001b[32mLine ${index + 1}\u001b[0m\u0000`,
    }));
    const text = formatConsolePlainText(rows);
    const output = text.split('\n');
    expect(output).toHaveLength(2000);
    expect(output[0]).toBe(`${formatClock(t0)} Line 1`);
    expect(output[1999]).toBe(`${formatClock(t0 + 199_000)} Line 2000`);
  });

  it('builds a safe download file name with the local timestamp', () => {
    const at = new Date(2026, 4, 3, 9, 5, 7);
    expect(consoleDownloadFileName('Survival', at)).toBe('Survival-console-2026-05-03-090507.log');
    expect(consoleDownloadFileName('My / Server: "1"!', at)).toBe('My-Server-1-console-2026-05-03-090507.log');
    expect(consoleDownloadFileName('???', at)).toBe('server-console-2026-05-03-090507.log');
  });
});

describe('ConsoleTab copy and download', () => {
  function setup(serverName = 'Survival / #1'): void {
    mockApi({
      ...baseRoutes(serverFixture({ name: serverName })),
      'GET /api/servers/srv-1/console/history': () => ({ body: { lines: [] } }),
    });
  }

  it('copies and downloads only the shown filtered lines with timestamps and stripped ANSI/control chars', async () => {
    setup();
    const { createObjectURL, revokeObjectURL } = stubObjectUrls('blob:console-test');

    let downloadName = '';
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      downloadName = this.download;
    });

    const user = userEvent.setup();
    // after setup(): user-event puts its own clipboard stub in place
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<App />);
    await screen.findByRole('log', { name: /Console of/ });
    await consoleConnected();

    expect(screen.getByRole('button', { name: 'Copy' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Download' })).toBeDisabled();

    const t1 = Date.UTC(2026, 4, 3, 10, 15, 0);
    const t2 = Date.UTC(2026, 4, 3, 10, 15, 5);
    const t3 = Date.UTC(2026, 4, 3, 10, 15, 10);
    act(() => {
      const sock = consoleSocket();
      sock.open();
      sock.receive({
        type: 'history',
        lines: [
          { ...line(1, '\u001b[32mPlayer Alex joined\u001b[0m', 'stdout'), time: t1 },
          { ...line(2, '\u001b[31mERROR\u001b[0m: chunk failed\u0007\r', 'stderr'), time: t2 },
          { ...line(3, 'say hello', 'input'), time: t3 },
        ],
      });
    });

    expect(await screen.findByText(/chunk failed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Download' })).toBeEnabled();

    await user.type(screen.getByLabelText('Filter console'), 'chunk');
    await waitFor(() => expect(screen.queryByText(/Player Alex/)).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Copy' }));
    const expected = `${formatClock(t2)} ERROR: chunk failed`;
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(expected));
    expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Download' }));
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(downloadName).toMatch(/^Survival-1-console-\d{4}-\d{2}-\d{2}-\d{6}\.log$/);
    const blob = createObjectURL.mock.calls[0]?.[0];
    expect(blob).toBeInstanceOf(Blob);
    expect(await readBlob(blob as Blob)).toBe(expected);
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:console-test'));
  });

  it('revokes pending object URLs immediately on unmount', async () => {
    setup('Survival');
    const { revokeObjectURL } = stubObjectUrls('blob:unmount-test');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const user = userEvent.setup();
    const { unmount } = render(<App />);
    await screen.findByRole('log', { name: /Console of/ });
    await consoleConnected();

    act(() => {
      const sock = consoleSocket();
      sock.open();
      sock.receive({ type: 'history', lines: [line(1, 'Server started')] });
    });
    expect(await screen.findByText('Server started')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Download' }));
    unmount();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:unmount-test');
  });
});
