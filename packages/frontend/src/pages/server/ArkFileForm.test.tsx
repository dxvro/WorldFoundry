import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';

const GUS = [
  '; kept',
  '[ServerSettings]',
  'XPMultiplier=1.000000',
  'serverPVE=true',
  'TamingSpeedMultiplier=3.0',
  'ServerPassword=hidden-join',
  'ServerAdminPassword=hidden-admin',
  'ModPassword=hidden-mod',
  'ModSetting=7',
  'Ban=a',
  'Ban=b',
  '',
  '[/Script/Engine.GameUserSettings]',
  'ResolutionSizeX=1280',
  '',
].join('\r\n');
const GAME_SECTION = '[/script/shootergame.shootergamemode]';

let api: MockApi;
beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

const PUT = 'PUT /api/servers/srv-1/config-files/';
interface Options {
  game?: string;
  gus?: string;
  gameIni?: string | null;
  status?: Record<string, unknown>;
}
async function open({ game = 'asa', gus = GUS, gameIni = null, status = offline }: Options = {}): Promise<UserEvent> {
  const stored: Record<string, string | null> = { gameusersettings: gus, game: gameIni };
  const file = (key: string) => ({ key, label: key === 'game' ? 'Game.ini' : 'GameUserSettings.ini', description: '', path: `Config/${key}.ini`, format: 'ini', exists: stored[key] !== null, sizeBytes: 1 });
  const routes = Object.fromEntries(
    Object.keys(stored).flatMap((key) => [
      [`GET /api/servers/srv-1/config-files/${key}`, () => ({ body: { file: file(key), text: stored[key] ?? '' } })],
      [
        `${PUT}${key}`,
        (call: { body: unknown }) => {
          stored[key] = (call.body as { text: string }).text;
          return { body: { file: file(key), text: stored[key] } };
        },
      ],
    ]),
  );
  api = mockApi({
    ...baseRoutes(serverFixture({ game, loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 7777, gameSettings: '{}', status })),
    'GET /api/servers/srv-1/config-files': () => ({ body: { files: Object.keys(stored).map(file) } }),
    ...routes,
  });
  window.history.replaceState(null, '', '/servers/srv-1/files');
  const user = userEvent.setup();
  render(<App />);
  await screen.findByRole('tab', { name: 'Game.ini' });
  return user;
}

const rowOf = (key: string): HTMLElement => {
  const row = screen.getAllByTestId('property-row').find((candidate) => candidate.getAttribute('data-key') === key);
  if (row === undefined) throw new Error(`no row for ${key}`);
  return row;
};
const hasRow = (key: string): boolean => screen.queryAllByTestId('property-row').some((candidate) => candidate.getAttribute('data-key') === key);
const inputOf = (key: string): HTMLElement => within(rowOf(key)).getByRole('textbox');
const switchOf = (key: string): HTMLElement => within(rowOf(key)).getByRole('switch');
const save = (): HTMLElement => screen.getByRole('button', { name: 'Save changes' });
const sent = (key: string): unknown[] => api.callsTo(`${PUT}${key}`).map((call) => call.body);
const enter = async (user: UserEvent, key: string, value: string): Promise<void> => {
  await user.clear(inputOf(key));
  await user.type(inputOf(key), value);
};

describe('the form for GameUserSettings.ini', () => {
  it('shows the settings with label, explanation, default and state', async () => {
    await open();
    expect(await screen.findByRole('region', { name: 'Most wanted' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Form' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(rowOf('TamingSpeedMultiplier')).getByLabelText('Taming speed')).toHaveValue('3.0');
    expect(rowOf('TamingSpeedMultiplier')).toHaveTextContent('Default: 1');
    expect(rowOf('HarvestAmountMultiplier')).toHaveTextContent('not in the file');
    expect(inputOf('HarvestAmountMultiplier')).toHaveValue('1');
    expect(switchOf('serverPVE')).toHaveAttribute('aria-checked', 'true');
    expect(switchOf('ServerCrosshair')).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('No changes')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('writes exactly the changed lines and keeps the rest of the file', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    await user.click(switchOf('serverPVE'));
    await user.click(switchOf('ServerCrosshair'));
    await enter(user, 'HarvestAmountMultiplier', '2,5');
    expect(inputOf('HarvestAmountMultiplier')).toHaveValue('2.5');
    expect(screen.getByText('3 changes')).toBeInTheDocument();
    expect(within(rowOf('serverPVE')).getByText('Changed')).toBeInTheDocument();
    await user.click(save());
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    const expected = GUS.replace('serverPVE=true', 'serverPVE=False').replace('Ban=b\r\n', 'Ban=b\r\nServerCrosshair=False\r\nHarvestAmountMultiplier=2.5\r\n');
    expect(sent('gameusersettings')).toEqual([{ text: expected }]);
    expect(screen.getByText('No changes')).toBeInTheDocument();
  });

  it('goes back to no changes when values are entered back, also in another spelling', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    await user.click(switchOf('serverPVE'));
    await user.click(switchOf('serverPVE'));
    await user.click(switchOf('ServerCrosshair'));
    await user.click(switchOf('ServerCrosshair'));
    await enter(user, 'XPMultiplier', '1');
    await enter(user, 'HarvestAmountMultiplier', '1.0');
    await user.tab();
    expect(screen.getByText('No changes')).toBeInTheDocument();
    expect(inputOf('XPMultiplier')).toHaveValue('1.000000');
    expect(save()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard' })).toBeDisabled();
  });

  it('marks invalid numbers and blocks saving', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    await enter(user, 'TamingSpeedMultiplier', 'fast');
    expect(within(rowOf('TamingSpeedMultiplier')).getByRole('alert')).toHaveTextContent('Enter a number of 0 or more.');
    expect(inputOf('TamingSpeedMultiplier')).toBeInvalid();
    expect(save()).toBeDisabled();
    await enter(user, 'TamingSpeedMultiplier', '4');
    expect(save()).toBeEnabled();
    await enter(user, 'TheMaxStructuresInRange', '1.5');
    expect(within(rowOf('TheMaxStructuresInRange')).getByRole('alert')).toHaveTextContent('Enter a whole number of 0 or more.');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(inputOf('TamingSpeedMultiplier')).toHaveValue('3.0');
    expect(within(rowOf('TamingSpeedMultiplier')).queryByRole('alert')).not.toBeInTheDocument();
  });

  it('removes the line with "Use default", and typing brings it back to its place', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    expect(within(rowOf('HarvestAmountMultiplier')).queryByRole('button')).not.toBeInTheDocument();
    await user.click(within(rowOf('TamingSpeedMultiplier')).getByRole('button', { name: 'Use the default for Taming speed' }));
    expect(inputOf('TamingSpeedMultiplier')).toHaveValue('1');
    expect(rowOf('TamingSpeedMultiplier')).toHaveTextContent('not in the file');
    await user.click(save());
    await waitFor(() => expect(sent('gameusersettings')).toEqual([{ text: GUS.replace('TamingSpeedMultiplier=3.0\r\n', '') }]));

    await user.click(within(rowOf('XPMultiplier')).getByRole('button', { name: 'Use the default for Experience' }));
    await enter(user, 'XPMultiplier', '2');
    await user.click(save());
    await waitFor(() => expect(sent('gameusersettings')[1]).toEqual({ text: GUS.replace('TamingSpeedMultiplier=3.0\r\n', '').replace('1.000000', '2') }));
  });

  it('never shows the passwords, and points to the settings tab', async () => {
    await open();
    await screen.findByRole('region', { name: 'Other entries' });
    expect(hasRow('ServerPassword')).toBe(false);
    expect(hasRow('ServerAdminPassword')).toBe(false);
    expect(document.body.innerHTML).not.toContain('hidden-join');
    expect(document.body.innerHTML).not.toContain('hidden-admin');
    expect(within(rowOf('ModPassword')).getByLabelText('ModPassword')).toHaveAttribute('type', 'password');
    expect(screen.getByText(/Server name, passwords and player limit are set under Settings > General/)).toBeInTheDocument();
  });

  it('offers the join password of ARK: Survival Evolved, hidden until asked', async () => {
    const user = await open({ game: 'ark' });
    await screen.findByRole('region', { name: 'Players' });
    const input = within(rowOf('ServerPassword')).getByLabelText('Join password');
    expect(input).toHaveAttribute('type', 'password');
    await user.click(within(rowOf('ServerPassword')).getByRole('button', { name: 'Join password: show or hide value' }));
    expect(input).toHaveAttribute('type', 'text');
    expect(hasRow('ServerAdminPassword')).toBe(false);
  });

  it('edits, removes and adds other entries and leaves repeated ones to the text', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Other entries' });
    expect(rowOf('Ban')).toHaveTextContent('2 entries with this name');
    expect(within(rowOf('Ban')).queryByRole('textbox')).not.toBeInTheDocument();
    expect(hasRow('ResolutionSizeX')).toBe(false);
    expect(screen.getByText(/The file also has sections that are not shown here/)).toBeInTheDocument();

    await user.click(within(rowOf('ModSetting')).getByRole('button', { name: 'Remove entry ModSetting' }));
    expect(rowOf('ModSetting')).toHaveTextContent('Will be removed when saving');
    await user.click(screen.getByRole('button', { name: 'Undo removing ModSetting' }));
    expect(screen.getByText('No changes')).toBeInTheDocument();
    await enter(user, 'ModSetting', '8');

    const add = screen.getByRole('region', { name: 'Add a custom entry' });
    const stage = within(add).getByRole('button', { name: 'Stage entry' });
    for (const [name, message] of [
      ['a=b', /Invalid key/],
      ['xpmultiplier', /already exists/],
      ['rconport', /sets this value itself/],
    ] as const) {
      await user.clear(within(add).getByLabelText('Key'));
      await user.type(within(add).getByLabelText('Key'), name);
      await user.click(stage);
      expect(within(add).getByRole('alert')).toHaveTextContent(message);
    }
    await user.clear(within(add).getByLabelText('Key'));
    await user.type(within(add).getByLabelText('Key'), 'MaxTrainCars');
    await user.type(within(add).getByLabelText('Value'), '12');
    await user.click(stage);
    expect(rowOf('MaxTrainCars')).toHaveTextContent('new');
    await user.click(save());
    await waitFor(() => expect(sent('gameusersettings')).toEqual([{ text: GUS.replace('ModSetting=7', 'ModSetting=8').replace('Ban=b\r\n', 'Ban=b\r\nMaxTrainCars=12\r\n') }]));
  });

  it('searches, and filters by differences from the default without hiding the field in use', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    await user.type(screen.getByLabelText('Search settings'), 'thirst');
    expect(screen.getAllByTestId('property-row').map((row) => row.getAttribute('data-key'))).toEqual(['PlayerCharacterWaterDrainMultiplier']);
    await user.clear(screen.getByLabelText('Search settings'));
    await user.click(screen.getByLabelText('Only differences from the default'));
    expect(screen.getAllByTestId('property-row').map((row) => row.getAttribute('data-key'))).toEqual(['serverPVE', 'TamingSpeedMultiplier', 'ModPassword', 'ModSetting', 'Ban']);
    await enter(user, 'TamingSpeedMultiplier', '1');
    await user.type(inputOf('TamingSpeedMultiplier'), '.5');
    expect(inputOf('TamingSpeedMultiplier')).toHaveValue('1.5');
  });

  it('shares its changes with the text view', async () => {
    const gus = GUS.replaceAll('\r\n', '\n');
    const user = await open({ gus });
    await screen.findByRole('region', { name: 'Most wanted' });
    await user.click(switchOf('serverPVE'));
    await user.click(screen.getByRole('button', { name: 'Text' }));
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Text of GameUserSettings.ini');
    expect(editor).toHaveValue(gus.replace('serverPVE=true', 'serverPVE=False'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await user.click(editor);
    editor.setSelectionRange(0, 0);
    await user.paste('; more\n');
    await user.click(screen.getByRole('button', { name: 'Form' }));
    expect(switchOf('serverPVE')).toHaveAttribute('aria-checked', 'false');
    await user.click(switchOf('serverPVE'));
    expect(screen.getByText('Changes in the text')).toBeInTheDocument();
    await user.click(save());
    await waitFor(() => expect(sent('gameusersettings')).toEqual([{ text: `; more\n${gus}` }]));
  });

  it('takes text with spaces, key by key, and saves it right after typing', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Message of the day' });
    await user.type(inputOf('Message'), 'Hello big world');
    expect(inputOf('Message')).toHaveValue('Hello big world');
    await enter(user, 'ModSetting', 'one two ');
    expect(inputOf('ModSetting')).toHaveValue('one two ');
    const secret = within(rowOf('SpectatorPassword')).getByLabelText('Spectator password');
    await user.type(secret, 'look at me');
    expect(secret).toHaveValue('look at me');
    await user.click(save());
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    const expected = `${GUS.replace('ModSetting=7', 'ModSetting=one two').replace('Ban=b\r\n', 'Ban=b\r\nSpectatorPassword=look at me\r\n')}\r\n[MessageOfTheDay]\r\nMessage=Hello big world\r\n`;
    expect(sent('gameusersettings')).toEqual([{ text: expected }]);
    // the space at the end is not part of the value
    expect(inputOf('ModSetting')).toHaveValue('one two');
  });

  it('puts a space at the end into the field only while it is in use', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Message of the day' });
    await user.type(inputOf('Message'), '  ');
    expect(inputOf('Message')).toHaveValue('  ');
    expect(screen.getByText('No changes')).toBeInTheDocument();
    await user.tab();
    expect(inputOf('Message')).toHaveValue('');
  });

  it('drops what is typed with "Discard" and "Use default", also while the field keeps the focus', async () => {
    const user = await open({ gus: `${GUS}\r\n[MessageOfTheDay]\r\nMessage=Hi\r\n` });
    await screen.findByRole('region', { name: 'Message of the day' });
    await user.type(inputOf('Message'), ' there ');
    // fireEvent leaves the focus where it is
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(inputOf('Message')).toHaveFocus();
    expect(inputOf('Message')).toHaveValue('Hi');
    await user.type(inputOf('Message'), ' there ');
    fireEvent.click(within(rowOf('Message')).getByRole('button', { name: 'Use the default for Message' }));
    expect(inputOf('Message')).toHaveValue('');
    await user.type(inputOf('Message'), 'a b ');
    await user.click(within(rowOf('Message')).getByRole('button', { name: 'Use the default for Message' }));
    expect(inputOf('Message')).toHaveValue('');
    await user.type(inputOf('Message'), 'a b ');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(inputOf('Message')).toHaveValue('Hi');
    expect(screen.getByText('No changes')).toBeInTheDocument();
  });

  it('keeps CRLF in the text view, and is clean again when a change is typed back', async () => {
    const user = await open();
    await user.click(await screen.findByRole('button', { name: 'Text' }));
    const editor = screen.getByLabelText<HTMLTextAreaElement>('Text of GameUserSettings.ini');
    await user.type(editor, 'x');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await user.type(editor, '{Backspace}');
    expect(screen.queryByText('Unsaved changes')).not.toBeInTheDocument();
    // a match is selected where it is, not shifted by the line endings
    await user.keyboard('{Control>}f{/Control}');
    await user.type(await screen.findByRole('textbox', { name: 'Find in this file' }), 'ModSetting');
    await waitFor(() => expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe('ModSetting'));
    await user.type(editor, '; end{Enter}');
    await user.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(sent('gameusersettings')).toEqual([{ text: `${GUS}; end\r\n` }]));
  });

  it('is locked while the server runs, but can be searched', async () => {
    const user = await open({ status: { ...offline, state: 'online', pid: 1, startedAt: 1, port: 7777 } });
    await screen.findByRole('region', { name: 'Most wanted' });
    expect(screen.getByText(/Stop the server to change its settings files/)).toBeInTheDocument();
    expect(switchOf('serverPVE')).toBeDisabled();
    expect(inputOf('XPMultiplier')).toBeDisabled();
    expect(within(rowOf('XPMultiplier')).getByRole('button')).toBeDisabled();
    expect(within(rowOf('ModSetting')).getByRole('button')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stage entry' })).toBeDisabled();
    expect(save()).toBeDisabled();
    await user.type(screen.getByLabelText('Search settings'), 'XPMult');
    expect(screen.getAllByTestId('property-row')).toHaveLength(1);
  });
});

describe('the form for Game.ini', () => {
  it('shows the defaults when the file is missing, and saving creates the section', async () => {
    const user = await open();
    await user.click(screen.getByRole('tab', { name: 'Game.ini' }));
    expect(await screen.findByText(/that is normal: the game never creates it/)).toBeInTheDocument();
    await screen.findByRole('region', { name: 'Breeding' });
    expect(inputOf('BabyMatureSpeedMultiplier')).toHaveValue('1');
    expect(within(rowOf('PerLevelStatsMultiplier_DinoTamed[0]')).getByLabelText('Tames: Health')).toHaveValue('0.2');
    await enter(user, 'BabyMatureSpeedMultiplier', '10');
    await enter(user, 'PerLevelStatsMultiplier_Player[7]', '3');
    await user.click(save());
    await waitFor(() => expect(sent('game')).toEqual([{ text: `${GAME_SECTION}\nBabyMatureSpeedMultiplier=10\nPerLevelStatsMultiplier_Player[7]=3\n` }]));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/the game never creates it/)).not.toBeInTheDocument());
  });

  it('asks before unsaved changes of the form are lost', async () => {
    const user = await open();
    await screen.findByRole('region', { name: 'Most wanted' });
    await user.click(switchOf('serverPVE'));
    await user.click(screen.getByRole('tab', { name: 'Game.ini' }));
    expect(await screen.findByRole('dialog', { name: 'Discard the changes?' })).toHaveTextContent('GameUserSettings.ini has changes');
  });

  it('leaves the same file of other games to the plain editor', async () => {
    await open({ game: 'satisfactory' });
    expect(await screen.findByLabelText('Text of GameUserSettings.ini')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Form' })).not.toBeInTheDocument();
    expect(screen.queryAllByTestId('property-row')).toHaveLength(0);
  });
});
