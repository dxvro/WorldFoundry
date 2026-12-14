import { describe, expect, it } from 'vitest';
import { SYSTEM_TABS, invitePath, parseRoute, serverPath, systemPath } from './router';

describe('parseRoute', () => {
  it('knows the screens', () => {
    expect(parseRoute('/')).toEqual({ name: 'overview' });
    expect(parseRoute('/new')).toEqual({ name: 'new' });
    expect(parseRoute('/new/minecraft')).toEqual({ name: 'new-game', game: 'minecraft' });
    expect(parseRoute('/new/world')).toEqual({ name: 'new-world' });
    expect(parseRoute('/new/tetris')).toEqual({ name: 'not-found' });
    expect(parseRoute('/games')).toEqual({ name: 'games' });
    expect(parseRoute('/servers/abc')).toEqual({ name: 'server', id: 'abc', tab: 'overview' });
    expect(parseRoute('/servers/abc/console')).toEqual({ name: 'server', id: 'abc', tab: 'console' });
    expect(parseRoute('/servers/abc/mods')).toEqual({ name: 'server', id: 'abc', tab: 'mods' });
    expect(parseRoute('/servers/abc/store/')).toEqual({ name: 'server', id: 'abc', tab: 'store' });
    expect(parseRoute('/servers/abc/world')).toEqual({ name: 'server', id: 'abc', tab: 'world' });
    expect(parseRoute('/servers/abc/players/')).toEqual({ name: 'server', id: 'abc', tab: 'players' });
    expect(parseRoute('/servers/abc/backups')).toEqual({ name: 'server', id: 'abc', tab: 'backups' });
  });

  it('knows the page behind an invitation link', () => {
    expect(parseRoute('/invite')).toEqual({ name: 'invite' });
    expect(invitePath('abc')).toBe('/invite#abc');
  });

  it('rejects everything else', () => {
    for (const path of ['/servers', '/servers/abc/zzz', '/servers/abc/mods/x', '/api/servers', '/servers/%E0%A4%A']) {
      expect(parseRoute(path).name, path).toBe('not-found');
    }
  });

  it('knows the parts of the System page and opens the first one for an unknown part', () => {
    expect(parseRoute('/system')).toEqual({ name: 'system', tab: 'general' });
    for (const tab of SYSTEM_TABS) expect(parseRoute(systemPath(tab))).toEqual({ name: 'system', tab });
    expect(systemPath('general')).toBe('/system');
    expect(parseRoute('/system/nonsense')).toEqual({ name: 'system', tab: 'general' });
    expect(parseRoute('/system/access/more')).toEqual({ name: 'not-found' });
  });

  it('builds paths that parse back', () => {
    expect(parseRoute(serverPath('a b/c', 'config'))).toEqual({ name: 'server', id: 'a b/c', tab: 'config' });
    expect(serverPath('x')).toBe('/servers/x');
  });
});
