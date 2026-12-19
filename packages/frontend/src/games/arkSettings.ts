import type { GameId } from '@worldfoundry/backend/contract';

// The settings of GameUserSettings.ini and Game.ini that server owners change most, for the form on the "Settings files"
// page. The texts are in i18n/locales/en/arkSettings.ts, typed against the keys here: one without a label is a compile
// error. Everything else in the files is shown under "Other entries" or only in the text view.

export type ArkGame = Extract<GameId, 'ark' | 'asa'>;
export type ArkCategory = 'popular' | 'world' | 'players' | 'creatures' | 'structures' | 'pvp' | 'transfers' | 'motd' | 'advanced' | 'breeding' | 'xp' | 'harvest' | 'levels';

export interface ArkSetting {
  key: string;
  category: ArkCategory;
  type: 'boolean' | 'integer' | 'decimal' | 'text';
  // what the game uses when the key is missing
  default: string;
  min?: number;
  max?: number;
  // only when it is not the main section of the file
  section?: string;
  secret?: boolean;
  // only when one of the two games has it
  games?: readonly ArkGame[];
}

// [ServerSettings] of GameUserSettings.ini
export const GAME_USER_SETTINGS = [
  // popular
  { key: 'serverPVE', category: 'popular', type: 'boolean', default: 'False' },
  { key: 'XPMultiplier', category: 'popular', type: 'decimal', default: '1', min: 0 },
  { key: 'TamingSpeedMultiplier', category: 'popular', type: 'decimal', default: '1', min: 0 },
  { key: 'HarvestAmountMultiplier', category: 'popular', type: 'decimal', default: '1', min: 0 },
  { key: 'ItemStackSizeMultiplier', category: 'popular', type: 'decimal', default: '1', min: 0 },
  { key: 'DifficultyOffset', category: 'popular', type: 'decimal', default: '1', min: 0, max: 1 },
  { key: 'OverrideOfficialDifficulty', category: 'popular', type: 'decimal', default: '0', min: 0 },
  { key: 'ServerHardcore', category: 'popular', type: 'boolean', default: 'False' },
  { key: 'AllowThirdPersonPlayer', category: 'popular', type: 'boolean', default: 'True' },
  { key: 'ServerCrosshair', category: 'popular', type: 'boolean', default: 'True' },
  { key: 'ShowMapPlayerLocation', category: 'popular', type: 'boolean', default: 'True' },
  { key: 'ShowFloatingDamageText', category: 'popular', type: 'boolean', default: 'False' },
  { key: 'AllowHitMarkers', category: 'popular', type: 'boolean', default: 'True' },
  { key: 'AutoSavePeriodMinutes', category: 'popular', type: 'decimal', default: '15', min: 1 },
  // world
  { key: 'DayCycleSpeedScale', category: 'world', type: 'decimal', default: '1', min: 0 },
  { key: 'DayTimeSpeedScale', category: 'world', type: 'decimal', default: '1', min: 0 },
  { key: 'NightTimeSpeedScale', category: 'world', type: 'decimal', default: '1', min: 0 },
  { key: 'ResourcesRespawnPeriodMultiplier', category: 'world', type: 'decimal', default: '1', min: 0 },
  { key: 'HarvestHealthMultiplier', category: 'world', type: 'decimal', default: '1', min: 0 },
  { key: 'DisableWeatherFog', category: 'world', type: 'boolean', default: 'False' },
  { key: 'RandomSupplyCratePoints', category: 'world', type: 'boolean', default: 'False' },
  // players
  { key: 'ServerPassword', category: 'players', type: 'text', default: '', secret: true, games: ['ark'] },
  { key: 'PlayerDamageMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PlayerResistanceMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PlayerCharacterHealthRecoveryMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PlayerCharacterStaminaDrainMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PlayerCharacterFoodDrainMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PlayerCharacterWaterDrainMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'PreventDiseases', category: 'players', type: 'boolean', default: 'False' },
  { key: 'EnablePvPGamma', category: 'players', type: 'boolean', default: 'False' },
  { key: 'DisablePvEGamma', category: 'players', type: 'boolean', default: 'False' },
  { key: 'ImplantSuicideCD', category: 'players', type: 'integer', default: '28800', min: 0, games: ['asa'] },
  { key: 'globalVoiceChat', category: 'players', type: 'boolean', default: 'False' },
  { key: 'ProximityChat', category: 'players', type: 'boolean', default: 'False' },
  { key: 'AlwaysNotifyPlayerLeft', category: 'players', type: 'boolean', default: 'False' },
  { key: 'DontAlwaysNotifyPlayerJoined', category: 'players', type: 'boolean', default: 'False' },
  // creatures
  { key: 'DinoCountMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoDamageMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoResistanceMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'TamedDinoDamageMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'TamedDinoResistanceMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoCharacterHealthRecoveryMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoCharacterStaminaDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoCharacterFoodDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'MaxTamedDinos', category: 'creatures', type: 'decimal', default: '5000', min: 0 },
  { key: 'MaxPersonalTamedDinos', category: 'creatures', type: 'decimal', default: '0', min: 0 },
  { key: 'AllowRaidDinoFeeding', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'AllowFlyerCarryPvE', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'AllowAnyoneBabyImprintCuddle', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'DisableImprintDinoBuff', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'DisableDinoDecayPvE', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'PvEDinoDecayPeriodMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'ServerAutoForceRespawnWildDinosInterval', category: 'creatures', type: 'decimal', default: '0', min: 0 },
  { key: 'EnableCryoSicknessPVE', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'DisableCryopodEnemyCheck', category: 'creatures', type: 'boolean', default: 'False', games: ['asa'] },
  { key: 'DisableCryopodFridgeRequirement', category: 'creatures', type: 'boolean', default: 'False', games: ['asa'] },
  // structures
  { key: 'TheMaxStructuresInRange', category: 'structures', type: 'integer', default: '10500', min: 0 },
  { key: 'StructureDamageMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'StructureResistanceMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'AlwaysAllowStructurePickup', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'StructurePickupTimeAfterPlacement', category: 'structures', type: 'decimal', default: '30', min: 0 },
  { key: 'StructurePickupHoldDuration', category: 'structures', type: 'decimal', default: '0.5', min: 0 },
  { key: 'StructurePreventResourceRadiusMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'PerPlatformMaxStructuresMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'MaxPlatformSaddleStructureLimit', category: 'structures', type: 'integer', default: '75', min: 0 },
  { key: 'OverrideStructurePlatformPrevention', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'AllowCaveBuildingPvE', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'PvEAllowStructuresAtSupplyDrops', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'DisableStructureDecayPvE', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'PvEStructureDecayPeriodMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'FastDecayUnsnappedCoreStructures', category: 'structures', type: 'boolean', default: 'False' },
  // pvp
  { key: 'AllowCaveBuildingPvP', category: 'pvp', type: 'boolean', default: 'True' },
  { key: 'PreventOfflinePvP', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'PreventOfflinePvPInterval', category: 'pvp', type: 'decimal', default: '0', min: 0 },
  { key: 'PreventTribeAlliances', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'TribeNameChangeCooldown', category: 'pvp', type: 'decimal', default: '15', min: 0 },
  // transfers
  { key: 'noTributeDownloads', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventDownloadSurvivors', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventDownloadItems', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventDownloadDinos', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventUploadSurvivors', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventUploadItems', category: 'transfers', type: 'boolean', default: 'False' },
  { key: 'PreventUploadDinos', category: 'transfers', type: 'boolean', default: 'False' },
  // motd
  { key: 'Message', category: 'motd', type: 'text', default: '', section: 'MessageOfTheDay' },
  { key: 'Duration', category: 'motd', type: 'decimal', default: '20', section: 'MessageOfTheDay', min: 0 },
  // advanced
  { key: 'SpectatorPassword', category: 'advanced', type: 'text', default: '', secret: true },
  { key: 'AdminLogging', category: 'advanced', type: 'boolean', default: 'False' },
  { key: 'KickIdlePlayersPeriod', category: 'advanced', type: 'decimal', default: '3600', min: 0 },
] as const satisfies readonly ArkSetting[];

// [/script/shootergame.shootergamemode] of Game.ini
export const GAME_SETTINGS = [
  // breeding
  { key: 'MatingIntervalMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'MatingSpeedMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'EggHatchSpeedMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyMatureSpeedMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyFoodConsumptionSpeedMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyCuddleIntervalMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyCuddleGracePeriodMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyCuddleLoseImprintQualitySpeedMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyImprintAmountMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'BabyImprintingStatScaleMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'LayEggIntervalMultiplier', category: 'breeding', type: 'decimal', default: '1', min: 0 },
  { key: 'bDisableDinoBreeding', category: 'breeding', type: 'boolean', default: 'False' },
  // xp
  { key: 'KillXPMultiplier', category: 'xp', type: 'decimal', default: '1', min: 0 },
  { key: 'HarvestXPMultiplier', category: 'xp', type: 'decimal', default: '1', min: 0 },
  { key: 'CraftXPMultiplier', category: 'xp', type: 'decimal', default: '1', min: 0 },
  { key: 'GenericXPMultiplier', category: 'xp', type: 'decimal', default: '1', min: 0 },
  { key: 'SpecialXPMultiplier', category: 'xp', type: 'decimal', default: '1', min: 0 },
  // harvest
  { key: 'PlayerHarvestingDamageMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'DinoHarvestingDamageMultiplier', category: 'harvest', type: 'decimal', default: '3.2', min: 0 },
  { key: 'SupplyCrateLootQualityMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 1, max: 5 },
  { key: 'FishingLootQualityMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 1, max: 5 },
  { key: 'bDisableLootCrates', category: 'harvest', type: 'boolean', default: 'False' },
  { key: 'CropGrowthSpeedMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'GlobalSpoilingTimeMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'GlobalItemDecompositionTimeMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'GlobalCorpseDecompositionTimeMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'FuelConsumptionIntervalMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'ResourceNoReplenishRadiusPlayers', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'ResourceNoReplenishRadiusStructures', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'PoopIntervalMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'BaseHexagonRewardMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  { key: 'HexagonCostMultiplier', category: 'harvest', type: 'decimal', default: '1', min: 0 },
  // creatures
  { key: 'bDisableDinoTaming', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'bDisableDinoRiding', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'bAllowFlyerSpeedLeveling', category: 'creatures', type: 'boolean', default: 'False' },
  { key: 'bAllowUnclaimDinos', category: 'creatures', type: 'boolean', default: 'True' },
  { key: 'PassiveTameIntervalMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'TamedDinoCharacterFoodDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'WildDinoCharacterFoodDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'TamedDinoTorporDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'WildDinoTorporDrainMultiplier', category: 'creatures', type: 'decimal', default: '1', min: 0 },
  { key: 'DestroyTamesOverLevelClamp', category: 'creatures', type: 'integer', default: '0', min: 0 },
  // structures
  { key: 'bLimitTurretsInRange', category: 'structures', type: 'boolean', default: 'True' },
  { key: 'LimitTurretsNum', category: 'structures', type: 'integer', default: '100', min: 0 },
  { key: 'LimitTurretsRange', category: 'structures', type: 'decimal', default: '10000', min: 0 },
  { key: 'bHardLimitTurretsInRange', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'DinoTurretDamageMultiplier', category: 'structures', type: 'decimal', default: '1', min: 0 },
  { key: 'PvPZoneStructureDamageMultiplier', category: 'structures', type: 'decimal', default: '6', min: 0 },
  { key: 'StructureDamageRepairCooldown', category: 'structures', type: 'integer', default: '180', min: 0 },
  { key: 'bDisableStructurePlacementCollision', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'bAllowPlatformSaddleMultiFloors', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'bIgnoreStructuresPreventionVolumes', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'bPassiveDefensesDamageRiderlessDinos', category: 'structures', type: 'boolean', default: 'False' },
  { key: 'FastDecayInterval', category: 'structures', type: 'integer', default: '43200', min: 0 },
  // players
  { key: 'bUseSingleplayerSettings', category: 'players', type: 'boolean', default: 'False' },
  { key: 'bAllowSpeedLeveling', category: 'players', type: 'boolean', default: 'False', games: ['asa'] },
  { key: 'bAllowUnlimitedRespecs', category: 'players', type: 'boolean', default: 'False' },
  { key: 'bAutoUnlockAllEngrams', category: 'players', type: 'boolean', default: 'False' },
  { key: 'bShowCreativeMode', category: 'players', type: 'boolean', default: 'False' },
  { key: 'bAllowCustomRecipes', category: 'players', type: 'boolean', default: 'True' },
  { key: 'CraftingSkillBonusMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'MaxFallSpeedMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'BaseTemperatureMultiplier', category: 'players', type: 'decimal', default: '1', min: 0 },
  { key: 'bUseCorpseLocator', category: 'players', type: 'boolean', default: 'True' },
  { key: 'MaxNumberOfPlayersInTribe', category: 'players', type: 'integer', default: '0', min: 0 },
  { key: 'MaxTribeLogs', category: 'players', type: 'integer', default: '400', min: 0 },
  // pvp
  { key: 'bDisableFriendlyFire', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'bPvEDisableFriendlyFire', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'bPvEAllowTribeWar', category: 'pvp', type: 'boolean', default: 'True' },
  { key: 'bPvEAllowTribeWarCancel', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'bIncreasePvPRespawnInterval', category: 'pvp', type: 'boolean', default: 'True' },
  { key: 'IncreasePvPRespawnIntervalBaseAmount', category: 'pvp', type: 'decimal', default: '60', min: 0 },
  { key: 'IncreasePvPRespawnIntervalMultiplier', category: 'pvp', type: 'decimal', default: '2', min: 0 },
  { key: 'IncreasePvPRespawnIntervalCheckPeriod', category: 'pvp', type: 'decimal', default: '300', min: 0 },
  { key: 'PreventOfflinePvPConnectionInvincibleInterval', category: 'pvp', type: 'decimal', default: '5', min: 0 },
  { key: 'bAutoPvETimer', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'bAutoPvEUseSystemTime', category: 'pvp', type: 'boolean', default: 'False' },
  { key: 'AutoPvEStartTimeSeconds', category: 'pvp', type: 'decimal', default: '0', min: 0, max: 86400 },
  { key: 'AutoPvEStopTimeSeconds', category: 'pvp', type: 'decimal', default: '0', min: 0, max: 86400 },
] as const satisfies readonly ArkSetting[];

export type ArkSettingKey = (typeof GAME_USER_SETTINGS)[number]['key'] | (typeof GAME_SETTINGS)[number]['key'];

// What one level point adds: PerLevelStatsMultiplier_<group>[<number of the stat>]
export const LEVEL_STATS = { 0: 'health', 1: 'stamina', 3: 'oxygen', 4: 'food', 5: 'water', 7: 'weight', 8: 'melee', 9: 'speed', 10: 'fortitude', 11: 'crafting' } as const;
export type LevelStat = (typeof LEVEL_STATS)[keyof typeof LEVEL_STATS];
export const LEVEL_GROUPS = ['Player', 'DinoTamed', 'DinoWild'] as const;
export type LevelGroup = (typeof LEVEL_GROUPS)[number];
const PLAYER_ONLY: readonly LevelStat[] = ['water', 'fortitude', 'crafting'];
// tames gain much less health and damage per level than wild creatures
const TAMED_DEFAULTS: Partial<Record<LevelStat, string>> = { health: '0.2', melee: '0.17' };

const LEVEL_SETTINGS: readonly (ArkSetting & { level: { group: LevelGroup; stat: LevelStat } })[] = LEVEL_GROUPS.flatMap((group) =>
  Object.entries(LEVEL_STATS)
    .filter(([, stat]) => group === 'Player' || !PLAYER_ONLY.includes(stat))
    .map(([index, stat]) => ({
      key: `PerLevelStatsMultiplier_${group}[${index}]`,
      category: 'levels' as const,
      type: 'decimal' as const,
      default: (group === 'DinoTamed' ? TAMED_DEFAULTS[stat] : undefined) ?? '1',
      min: 0,
      level: { group, stat },
    })),
);
const LEVELS = new Map(LEVEL_SETTINGS.map((setting) => [setting.key, setting.level]));
export const levelOf = (key: string): { group: LevelGroup; stat: LevelStat } | undefined => LEVELS.get(key);

const KNOWN_KEYS: ReadonlySet<string> = new Set([...GAME_USER_SETTINGS, ...GAME_SETTINGS].map((setting) => setting.key));
export const isArkSettingKey = (key: string): key is ArkSettingKey => KNOWN_KEYS.has(key);

export type ArkFileKey = 'gameusersettings' | 'game';

export interface ArkCatalog {
  game: ArkGame;
  file: ArkFileKey;
  // where the settings without a section of their own are, and all entries the catalog does not know
  section: string;
  settings: readonly ArkSetting[];
  categories: readonly ArkCategory[];
  // keys WorldFoundry sets itself at every start: not in the form and never listed, some are passwords
  managed: readonly string[];
}

const MANAGED = ['ServerAdminPassword', 'RCONEnabled', 'RCONPort', 'SessionName', 'Port', 'MaxPlayers', 'ActiveMods'];

// null: the file has no form, only the text
export function arkCatalog(game: GameId, file: string): ArkCatalog | null {
  if (game !== 'ark' && game !== 'asa') return null;
  const of = (settings: readonly ArkSetting[]): readonly ArkSetting[] => settings.filter((setting) => setting.games === undefined || setting.games.includes(game));
  if (file === 'gameusersettings') {
    return {
      game,
      file,
      section: 'ServerSettings',
      settings: of(GAME_USER_SETTINGS),
      categories: ['popular', 'world', 'players', 'creatures', 'structures', 'pvp', 'transfers', 'motd', 'advanced'],
      // the join password of ARK: Survival Evolved is only in this file, so there it belongs into the form
      managed: game === 'asa' ? ['ServerPassword', ...MANAGED] : MANAGED,
    };
  }
  if (file === 'game') {
    return {
      game,
      file,
      section: '/script/shootergame.shootergamemode',
      settings: of([...GAME_SETTINGS, ...LEVEL_SETTINGS]),
      categories: ['breeding', 'xp', 'harvest', 'creatures', 'structures', 'players', 'pvp', 'levels'],
      managed: [],
    };
  }
  return null;
}

export const sectionOf = (catalog: ArkCatalog, setting: ArkSetting | undefined): string => setting?.section ?? catalog.section;

// The game also reads 1, yes and on
export const isTrue = (value: string): boolean => /^(true|1|yes|on)$/i.test(value.trim());

const NUMBER = { integer: /^[+-]?\d+$/, decimal: /^[+-]?(\d+\.?\d*|\.\d+)$/ };
export function numberOf(value: string, type: 'integer' | 'decimal'): number | null {
  const trimmed = value.trim();
  return NUMBER[type].test(trimmed) ? Number(trimmed) : null;
}

// Numbers count by their value as the game stores it (32 bit): 1, 1.0 and 1.000000 are the same, 0.300000012 is 0.3
export function sameValue(setting: ArkSetting, a: string, b: string): boolean {
  if (setting.type === 'boolean') return isTrue(a) === isTrue(b);
  if (setting.type === 'text') return a === b;
  // the game writes some whole numbers with decimals, so both kinds are compared as decimals
  const [left, right] = [numberOf(a, 'decimal'), numberOf(b, 'decimal')];
  return left === null || right === null ? a.trim() === b.trim() : Math.fround(left) === Math.fround(right);
}

export function isValidValue(setting: ArkSetting, value: string): boolean {
  if (setting.type === 'boolean' || setting.type === 'text') return true;
  const number = numberOf(value, setting.type);
  return number !== null && number >= (setting.min ?? -2_147_483_647) && number <= (setting.max ?? 2_147_483_647);
}
