import { describe, expect, it } from 'vitest';
import { getCurrentDictionary } from '../i18n';
import type { ServerView } from '../lib/types';
import { serverFixture } from '../test/mockApi';
import { joinHostOf } from './hosted';
import { GAME_ORDER } from './look';
import { GAME_UI, hasMods, loadsMods, tabsOf } from './ui';

const t = getCurrentDictionary();
const server = (game: ServerView['game'], port: number, settings: unknown): ServerView => serverFixture({ game, port, gameSettings: typeof settings === 'string' ? settings : JSON.stringify(settings) }) as unknown as ServerView;
const describeServer = (view: ServerView): [string[], string] => [GAME_UI[view.game].facts(view, t), GAME_UI[view.game].ports(view, t)];

describe('the table of games', () => {
  it('has the basic parts for every game, and fetches every bundle it names', async () => {
    expect(Object.keys(GAME_UI).sort()).toEqual([...GAME_ORDER].sort());
    for (const game of GAME_ORDER) {
      expect(tabsOf(game), game).toEqual(expect.arrayContaining(['overview', 'console', 'players', 'backups', 'config']));
      expect(tabsOf(game)[0]).toBe('overview');
      for (const part of Object.values(GAME_UI[game].tabs)) await expect(part.load()).resolves.toBeDefined();
    }
  }, 60_000);

  it('names what tells servers of a game apart, and their ports', () => {
    expect(describeServer(server('asa', 7777, { map: 'TheCenter_WP' }))).toEqual([['Map The Center'], 'Port 7777']);
    expect(describeServer(server('asa', 7777, { map: 'Custom_WP' }))[0]).toEqual(['Map Custom_WP']);
    expect(describeServer(server('valheim', 2456, { world: 'Midgard', queryPort: 2457 }))).toEqual([['World Midgard'], 'Port 2456 (UDP), query 2457']);
    expect(describeServer(server('sevendays', 26900, { world: 'RWG' }))).toEqual([['World RWG'], 'Ports 26900 to 26902']);
    expect(describeServer(server('palworld', 8211, { queryPort: 27015 }))).toEqual([[], 'Port 8211 (UDP), query 27015']);
    expect(describeServer(server('terraria', 7777, { world: 'Corruption' }))).toEqual([['World Corruption'], 'Port 7777']);
    expect(describeServer(server('terraria', 7777, { world: 'Corruption', program: 'vanilla' }))[0]).toEqual(['World Corruption']);
    expect(describeServer(server('terraria', 7777, { world: 'Corruption', program: 'tmodloader' }))[0]).toEqual(['World Corruption', 'tModLoader']);
    expect(describeServer(server('vrising', 9876, { saveName: 'world1', queryPort: 9877 }))).toEqual([['World world1'], 'Port 9876 (UDP), query 9877']);
    expect(describeServer(server('astroneer', 8777, { maxPlayers: 8, rconPort: 1234 }))).toEqual([[], 'Port 8777']);
  });

  it('names the public address of an Astroneer server as the one to join, never that of the home network', () => {
    expect(joinHostOf(server('valheim', 2456, {}), '192.168.1.5')).toBe('192.168.1.5');
    expect(joinHostOf(server('astroneer', 8777, { publicIp: '8.8.8.8' }), '192.168.1.5')).toBe('8.8.8.8');
    expect(joinHostOf(server('astroneer', 8777, { publicIp: '' }), '192.168.1.5')).toBeNull();
    expect(joinHostOf(server('astroneer', 8777, '{'), '192.168.1.5')).toBeNull();
    // a guest does not get the settings
    expect(joinHostOf({ game: 'astroneer' }, '192.168.1.5')).toBeNull();
  });

  it('knows which games have mods, and offers no part for them in the others', () => {
    expect(GAME_ORDER.filter((game) => !hasMods(game))).toEqual(['astroneer']);
    expect(tabsOf('astroneer')).toEqual(['overview', 'console', 'players', 'backups', 'config', 'files']);
    expect(GAME_UI.astroneer.worldFiles).toBe('.savegame,.zip,.tar.gz,.tgz');
  });

  it('offers the settings of mods after the mods themselves, for every game that has some', () => {
    for (const game of GAME_ORDER) {
      expect(tabsOf(game).includes('mod-settings'), game).toBe(hasMods(game));
      if (!hasMods(game)) continue;
      const first = tabsOf(game).findIndex((part) => ['mods', 'workshop', 'ficsit', 'thunderstore'].includes(part));
      expect(first, game).toBeGreaterThan(0);
      expect(tabsOf(game).indexOf('mod-settings'), game).toBeGreaterThan(first);
    }
    expect(loadsMods(serverFixture({ loader: 'vanilla' }) as unknown as ServerView)).toBe(false);
    expect(loadsMods(serverFixture({ loader: 'paper' }) as unknown as ServerView)).toBe(true);
    expect(loadsMods(server('terraria', 7777, { program: 'vanilla' }))).toBe(false);
    expect(loadsMods(server('terraria', 7777, { program: 'tmodloader' }))).toBe(true);
    expect(loadsMods(server('astroneer', 8777, {}))).toBe(false);
    expect(loadsMods({ ...server('valheim', 2456, {}), loader: 'vanilla' })).toBe(true);
  });

  it('falls back to the plain port when the stored settings are damaged', () => {
    for (const game of GAME_ORDER) {
      if (game === 'minecraft' || game === 'sevendays') continue;
      expect(describeServer(server(game, 5000, '{')), game).toEqual([[], 'Port 5000']);
    }
  });
});
