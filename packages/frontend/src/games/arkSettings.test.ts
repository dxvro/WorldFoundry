import { describe, expect, it } from 'vitest';
import { en } from '../i18n/locales/en';
import { arkCatalog, isArkSettingKey, isValidValue, levelOf, numberOf, sameValue, sectionOf, type ArkCatalog, type ArkSetting } from './arkSettings';

const of = (game: 'ark' | 'asa', file: string): ArkCatalog => {
  const catalog = arkCatalog(game, file);
  if (catalog === null) throw new Error(`no catalog for ${file}`);
  return catalog;
};
const keys = (catalog: ArkCatalog): string[] => catalog.settings.map((setting) => setting.key);
const decimal: ArkSetting = { key: 'x', category: 'xp', type: 'decimal', default: '1', min: 0 };

describe('the catalog of the ARK settings', () => {
  it('has every key once, with a valid default, a shown category and a text', () => {
    for (const game of ['ark', 'asa'] as const) {
      for (const file of ['gameusersettings', 'game']) {
        const catalog = of(game, file);
        const ids = catalog.settings.map((setting) => `${sectionOf(catalog, setting)}|${setting.key}`.toLowerCase());
        expect(new Set(ids).size).toBe(ids.length);
        for (const setting of catalog.settings) {
          expect(isValidValue(setting, setting.default), setting.key).toBe(true);
          if (setting.type === 'boolean') expect(['True', 'False'], setting.key).toContain(setting.default);
          expect(catalog.categories, setting.key).toContain(setting.category);
          expect(isArkSettingKey(setting.key) || levelOf(setting.key) !== undefined, setting.key).toBe(true);
          expect(catalog.managed.map((key) => key.toLowerCase())).not.toContain(setting.key.toLowerCase());
        }
        for (const category of catalog.categories) expect(catalog.settings.some((setting) => setting.category === category), category).toBe(true);
      }
    }
    for (const [key, text] of Object.entries(en.arkSettings.settings)) expect(text.label !== '' && text.help !== '', key).toBe(true);
  });

  it('knows the differences between the two games', () => {
    expect(keys(of('asa', 'game'))).toContain('bAllowSpeedLeveling');
    expect(keys(of('ark', 'game'))).not.toContain('bAllowSpeedLeveling');
    // only ARK: Survival Ascended has its join password on the settings tab
    expect(keys(of('ark', 'gameusersettings'))).toContain('ServerPassword');
    expect(keys(of('asa', 'gameusersettings'))).not.toContain('ServerPassword');
    expect(of('asa', 'gameusersettings').managed).toContain('ServerPassword');
  });

  it('has the stats that can be levelled for players, tames and wild creatures', () => {
    const levels = of('asa', 'game').settings.filter((setting) => setting.category === 'levels');
    expect(levels).toHaveLength(24);
    expect(levels.filter((setting) => setting.default !== '1').map((setting) => [setting.key, setting.default])).toEqual([
      ['PerLevelStatsMultiplier_DinoTamed[0]', '0.2'],
      ['PerLevelStatsMultiplier_DinoTamed[8]', '0.17'],
    ]);
    expect(levelOf('PerLevelStatsMultiplier_Player[10]')).toEqual({ group: 'Player', stat: 'fortitude' });
  });

  it('exists only for the two files of the two games', () => {
    expect(arkCatalog('zomboid', 'game')).toBeNull();
    expect(arkCatalog('satisfactory', 'gameusersettings')).toBeNull();
    expect(arkCatalog('asa', 'engine')).toBeNull();
  });
});

describe('values', () => {
  it('compares numbers as numbers and booleans in any spelling', () => {
    for (const [a, b] of [['1', '1.0'], ['1', '1.000000'], ['0.3', '0.300000012'], ['0.5', '.5']] as const) expect(sameValue(decimal, a, b), `${a} ${b}`).toBe(true);
    expect(sameValue(decimal, '0.3', '0.31')).toBe(false);
    expect(sameValue(decimal, '', '0')).toBe(false);
    expect(sameValue({ ...decimal, type: 'boolean' }, 'true', 'True')).toBe(true);
    expect(sameValue({ ...decimal, type: 'text' }, '1', '1.0')).toBe(false);
  });

  it('accepts only numbers within the limits', () => {
    for (const good of ['0', '1.5', '2.', '.5']) expect(isValidValue(decimal, good), good).toBe(true);
    for (const bad of ['', '-1', '1,5', '1.2.3', 'x', '1e5', 'Infinity']) expect(isValidValue(decimal, bad), bad).toBe(false);
    expect(isValidValue({ ...decimal, max: 5 }, '6')).toBe(false);
    expect(numberOf('1.5', 'integer')).toBeNull();
  });
});
