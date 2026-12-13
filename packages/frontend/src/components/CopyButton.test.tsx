import { act, fireEvent, render, screen } from '@testing-library/react';
import type { MouseEvent } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n';
import { CopyButton } from './CopyButton';

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value });
}

function setExecCommand(value: unknown): void {
  Object.defineProperty(document, 'execCommand', { configurable: true, value });
}

afterEach(() => {
  vi.useRealTimers();
  if (originalClipboard === undefined) delete (navigator as { clipboard?: unknown }).clipboard;
  else Object.defineProperty(navigator, 'clipboard', originalClipboard);
  if (originalExecCommand === undefined) delete (document as { execCommand?: unknown }).execCommand;
  else Object.defineProperty(document, 'execCommand', originalExecCommand);
});

describe('CopyButton', () => {
  it('copies via navigator.clipboard, announces "Copied" in a live region and resets', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    render(
      <I18nProvider>
        <CopyButton value="play.example.com:25565" label="Copy address play.example.com:25565" />
      </I18nProvider>,
    );
    const button = screen.getByRole('button', { name: 'Copy address play.example.com:25565' });
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveTextContent('');

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith('play.example.com:25565');
    expect(status).toHaveTextContent('Copied');

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(status).toHaveTextContent('');
  });

  it('falls back to a hidden textarea and document.execCommand("copy") on plain HTTP without navigator.clipboard', async () => {
    setClipboard(undefined);
    let copiedText = '';
    const execCommand = vi.fn((command: string) => {
      const active = document.activeElement;
      if (command === 'copy' && active instanceof HTMLTextAreaElement) copiedText = active.value;
      return true;
    });
    setExecCommand(execCommand);

    render(
      <I18nProvider>
        <CopyButton value="192.168.178.20:25565" label="Copy address" />
      </I18nProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
      await Promise.resolve();
    });
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copiedText).toBe('192.168.178.20:25565');
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
    // temporary textarea is cleaned up from the DOM
    expect(document.querySelector('textarea')).toBeNull();
  });

  it('falls back when navigator.clipboard rejects and shows a hint if both methods fail', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) });
    setExecCommand(vi.fn().mockReturnValue(false));

    render(
      <I18nProvider>
        <CopyButton value="[2001:db8::1]:25565" label="Copy address" />
      </I18nProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
      await Promise.resolve();
    });
    expect(screen.getByRole('status')).toHaveTextContent(/Could not copy/);
  });

  it('does not propagate clicks or trigger navigation when placed inside a clickable card', async () => {
    setClipboard({ writeText: vi.fn().mockResolvedValue(undefined) });
    const cardClick = vi.fn();
    const linkClick = vi.fn((event: MouseEvent<HTMLAnchorElement>) => event.preventDefault());
    render(
      <I18nProvider>
        <div onClick={cardClick}>
          <a href="/servers/srv-1" onClick={linkClick}>
            <span>Survival</span>
            <CopyButton value="192.168.1.5:25565" label="Copy address" />
          </a>
        </div>
      </I18nProvider>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy address' }));
      await Promise.resolve();
    });
    expect(cardClick).not.toHaveBeenCalled();
    expect(linkClick).not.toHaveBeenCalled();
    expect(screen.getByRole('status')).toHaveTextContent('Copied');
  });
});
