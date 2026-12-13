import { describe, expect, it } from 'vitest';
import { findMatches, matchFrom, stepMatch } from './textSearch';

describe('searching in a text', () => {
  it('finds every match without looking at upper and lower case', () => {
    expect(findMatches('Error, error; ERROR', 'error')).toEqual({ starts: [0, 7, 14], length: 5, capped: false });
    expect(findMatches('aaaa', 'aa').starts).toEqual([0, 2]);
    expect(findMatches('a.b', '.').starts).toEqual([1]);
    expect(findMatches('abc', '').starts).toEqual([]);
  });

  it('keeps positions right when a character changes its length in lower case', () => {
    const text = 'İİ error';
    const { starts, length } = findMatches(text, 'ERROR');
    expect(text.slice(starts[0], (starts[0] ?? 0) + length)).toBe('error');
  });

  it('stops collecting at the limit and says so', () => {
    expect(findMatches('x'.repeat(10), 'x', 3)).toEqual({ starts: [0, 1, 2], length: 1, capped: true });
    expect(findMatches('xxx', 'x', 3).capped).toBe(false);
  });

  it('steps around in both directions', () => {
    expect(stepMatch(2, 3, 1)).toBe(0);
    expect(stepMatch(0, 3, -1)).toBe(2);
    expect(stepMatch(0, 0, 1)).toBe(0);
    const matches = findMatches('a b a b a', 'a');
    expect(matchFrom(matches, 1)).toBe(1);
    expect(matchFrom(matches, 9)).toBe(0);
  });
});
