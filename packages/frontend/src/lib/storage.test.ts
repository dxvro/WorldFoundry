import { afterEach, describe, expect, it, vi } from 'vitest';
import { readChoices, writeChoices } from './storage';

interface Choices extends Record<string, string> {
  sort: 'game' | 'name';
  filter: 'all' | 'running';
}
const fields = { sort: ['game', 'name'], filter: ['all', 'running'] } as const;
const fallback: Choices = { sort: 'game', filter: 'all' };

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe('stored choices', () => {
  it('returns what was written', () => {
    writeChoices('k', { sort: 'name', filter: 'running' });
    expect(readChoices('k', fields, fallback)).toEqual({ sort: 'name', filter: 'running' });
  });

  it('replaces every value that is not offered, and survives damaged text', () => {
    window.localStorage.setItem('k', JSON.stringify({ sort: 'price', filter: 'running', extra: 1 }));
    expect(readChoices('k', fields, fallback)).toEqual({ sort: 'game', filter: 'running' });
    for (const text of ['{', 'null', '5', '[]', '"x"']) {
      window.localStorage.setItem('k', text);
      expect(readChoices('k', fields, fallback), text).toEqual(fallback);
    }
  });

  it('works without storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    expect(() => writeChoices('k', { sort: 'name' })).not.toThrow();
    expect(readChoices('k', fields, fallback)).toEqual(fallback);
  });
});
