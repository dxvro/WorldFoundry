import { describe, expect, it } from 'vitest';
import { forTextarea, fromTextarea, getValue, listEntries, listSections, removeKey, restoreKey, setValue, tidyAfterRemoval } from './ini';

const FILE = ['; made by hand', '[ServerSettings]', 'XPMultiplier=1.5', '# note', 'serverPVE = True  ', 'Url="http://x/?a=b"', '', '[SessionSettings]', 'XPMultiplier=9', ''].join('\r\n');

describe('reading an ini file', () => {
  it('finds values by section and key, ignoring upper and lower case', () => {
    expect(getValue(FILE, 'serversettings', 'xpmultiplier')).toBe('1.5');
    expect(getValue(FILE, 'ServerSettings', 'ServerPVE')).toBe('True');
    expect(getValue(FILE, 'ServerSettings', 'Url')).toBe('"http://x/?a=b"');
    expect(getValue(FILE, 'SessionSettings', 'XPMultiplier')).toBe('9');
    expect(getValue(FILE, 'ServerSettings', 'Missing')).toBeUndefined();
    expect(getValue('', 'ServerSettings', 'XPMultiplier')).toBeUndefined();
  });

  it('skips comments, lists repeated keys and lets the last one win', () => {
    const text = '[A]\n;X=1\n#X=2\nX=3\nItem=(Name="a",Count=1)\nItem=(Name="b")\nX=4';
    expect(listEntries(text, 'a')).toEqual([
      { key: 'X', value: '3' },
      { key: 'Item', value: '(Name="a",Count=1)' },
      { key: 'Item', value: '(Name="b")' },
      { key: 'X', value: '4' },
    ]);
    expect(getValue(text, 'A', 'x')).toBe('4');
    expect(listSections(FILE)).toEqual(['ServerSettings', 'SessionSettings']);
  });
});

describe('changing an ini file', () => {
  it('changes only the value of the line', () => {
    expect(setValue(FILE, 'ServerSettings', 'XPMULTIPLIER', '2')).toBe(FILE.replace('XPMultiplier=1.5', 'XPMultiplier=2'));
    expect(setValue(FILE, 'ServerSettings', 'ServerPVE', 'False')).toBe(FILE.replace('serverPVE = True  ', 'serverPVE = False  '));
    expect(setValue('[A]\nX=\nY= \n', 'A', 'X', '1')).toBe('[A]\nX=1\nY= \n');
    expect(setValue(FILE, 'ServerSettings', 'XPMultiplier', '1.5')).toBe(FILE);
  });

  it('changes every line of a repeated key, but only in its section', () => {
    expect(setValue('[A]\nX=1\nX=2\n[B]\nX=3\n', 'A', 'X', '5')).toBe('[A]\nX=5\nX=5\n[B]\nX=3\n');
  });

  it('handles keys with brackets', () => {
    const text = setValue('[G]\nPerLevel[1]=2\nPerLevel[10]=3\n', 'G', 'PerLevel[1]', '4');
    expect(text).toBe('[G]\nPerLevel[1]=4\nPerLevel[10]=3\n');
    expect(setValue(text, 'G', 'PerLevel[0]', '1.5')).toBe('[G]\nPerLevel[1]=4\nPerLevel[10]=3\nPerLevel[0]=1.5\n');
  });

  it('adds a key at the end of its section, before the blank lines, with the line endings of the file', () => {
    expect(setValue(FILE, 'ServerSettings', 'New', '1')).toBe(FILE.replace('?a=b"\r\n', '?a=b"\r\nNew=1\r\n'));
    expect(setValue('[A]\nX=1', 'A', 'Y', '2')).toBe('[A]\nX=1\nY=2');
    expect(setValue('[A]', 'A', 'Y', '2')).toBe('[A]\nY=2');
  });

  it('adds a missing section at the end and starts a new file with LF', () => {
    expect(setValue('', 'A', 'X', '1')).toBe('[A]\nX=1\n');
    expect(setValue('[B]\r\nY=1', 'A', 'X', '1')).toBe('[B]\r\nY=1\r\n\r\n[A]\r\nX=1\r\n');
    expect(setValue('[B]\nY=1\n\n', 'A', 'X', '1')).toBe('[B]\nY=1\n\n[A]\nX=1\n');
  });

  it('never lets a value start a new line', () => {
    expect(setValue('', 'A', 'X', 'a\nY=2\r\n[B]')).toBe('[A]\nX=a Y=2 [B]\n');
  });

  it('removes all lines of a key in its section', () => {
    expect(removeKey('[A]\nX=1\n; X\nx=2\n[B]\nX=3\n', 'A', 'X')).toBe('[A]\n; X\n[B]\nX=3\n');
    expect(removeKey(FILE, 'ServerSettings', 'Missing')).toBe(FILE);
  });
});

describe('the text of a browser field', () => {
  it('gets the line endings of the original back', () => {
    expect(forTextarea('a\r\nb\n')).toBe('a\nb\n');
    expect(fromTextarea('a\nb\nc\n', 'a\r\nb\r\n')).toBe('a\r\nb\r\nc\r\n');
    expect(fromTextarea('a\nb\nc\n', 'a\nb\n')).toBe('a\nb\nc\n');
    expect(fromTextarea('a\nb\n', '')).toBe('a\nb\n');
    // unchanged, also when the file mixes both
    expect(fromTextarea('a\nb\n', 'a\r\nb\n')).toBe('a\r\nb\n');
  });
});

describe('taking a change back', () => {
  it('puts a removed line back to its place, also after other changes', () => {
    for (const key of ['XPMultiplier', 'serverPVE', 'Url']) {
      expect(restoreKey(removeKey(FILE, 'ServerSettings', key), FILE, 'ServerSettings', key), key).toBe(FILE);
    }
    const changed = setValue(removeKey(FILE, 'ServerSettings', 'Url'), 'ServerSettings', 'serverPVE', 'False');
    expect(restoreKey(changed, FILE, 'ServerSettings', 'Url')).toBe(FILE.replace('serverPVE = True', 'serverPVE = False'));
    const gaps = '[A]\nX=1\n\n\nY=2\nY=3\n\nZ=4\n';
    expect(restoreKey(removeKey(gaps, 'A', 'Y'), gaps, 'A', 'Y')).toBe(gaps);
  });

  it('removes a section again that was only added for the change', () => {
    for (const original of ['', '[B]\nY=1\n', '[B]\r\nY=1']) {
      const added = setValue(original, 'A', 'X', '1');
      expect(tidyAfterRemoval(removeKey(added, 'A', 'X'), original, 'A')).toBe(original);
    }
    // an empty section that was there before stays
    expect(tidyAfterRemoval('[A]\n[B]\nY=2\n', '[A]\n[B]\nY=1\n', 'A')).toBe('[A]\n[B]\nY=2\n');
  });
});
