import { afterEach, describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard';

const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
const originalExecCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true });
}

function setExecCommand(fn: ((command: string) => boolean) | undefined): void {
  Object.defineProperty(document, 'execCommand', { value: fn, configurable: true, writable: true });
}

afterEach(() => {
  if (originalClipboard === undefined) Reflect.deleteProperty(navigator, 'clipboard');
  else Object.defineProperty(navigator, 'clipboard', originalClipboard);
  if (originalExecCommand === undefined) Reflect.deleteProperty(document, 'execCommand');
  else Object.defineProperty(document, 'execCommand', originalExecCommand);
});

describe('copyText', () => {
  it('uses navigator.clipboard.writeText when available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    setClipboard({ writeText });
    await expect(copyText('hello world')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello world');
  });

  it('falls back to a temporary textarea and execCommand when navigator.clipboard is missing', async () => {
    setClipboard(undefined);
    let copiedValue = '';
    const execCommand = vi.fn((command: string) => {
      const textarea = document.body.querySelector('textarea');
      copiedValue = textarea?.value ?? '';
      return command === 'copy';
    });
    setExecCommand(execCommand);

    await expect(copyText('plain http text')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(copiedValue).toBe('plain http text');
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('falls back to execCommand when navigator.clipboard.writeText rejects', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('not allowed')) });
    const execCommand = vi.fn(() => true);
    setExecCommand(execCommand);

    await expect(copyText('fallback text')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
    expect(document.body.querySelector('textarea')).toBeNull();
  });

  it('returns false when neither clipboard API nor execCommand succeeds', async () => {
    setClipboard(undefined);
    setExecCommand(() => false);
    await expect(copyText('cannot copy')).resolves.toBe(false);
    expect(document.body.querySelector('textarea')).toBeNull();
  });
});
