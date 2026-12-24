import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../../App';
import { parseConfig, setField } from '../../lib/modConfig';
import { FakeSocket } from '../../test/fakes';
import { baseRoutes, mockApi, offline, serverFixture, type MockApi } from '../../test/mockApi';

// the parsers themselves, but every call can be counted, and one value is refused
const REFUSED = 'My "best" Server';
vi.mock('../../lib/modConfig', async (original) => {
  const real = await original<typeof import('../../lib/modConfig')>();
  return {
    ...real,
    parseConfig: vi.fn(real.parseConfig),
    setField: vi.fn((...args: Parameters<typeof real.setField>) => (args[3] === REFUSED ? null : real.setField(...args))),
  };
});

const LOOT = [
  '## Settings file was created by plugin Epic Loot v0.10.0',
  '## Plugin GUID: randyknapp.mods.epicloot',
  '',
  '[Balance]',
  '',
  '## How much loot falls.',
  '# Setting type: Single',
  '# Default value: 1.5',
  '# Acceptable value range: From 0 to 10',
  'Drop Rate = 2.5',
  '',
  '## Items per chest.',
  '# Setting type: Int32',
  '# Default value: 3',
  'Chest Items = 3',
  '',
  '[General]',
  '',
  '## Writes more to the log.',
  '# Setting type: Boolean',
  '# Default value: false',
  'Verbose = false',
  '',
  '# Setting type: String',
  '# Default value: ',
  'Greeting = Hello there',
  '',
  '# Setting type: String',
  '# Default value: ',
  'Admin Password = hidden-one',
  '',
  '# Setting type: Mode',
  '# Default value: Normal',
  '# Acceptable values: Easy, Normal, Hard',
  'Mode = Normal',
  '',
].join('\r\n');

interface Fixture {
  text: string;
  mod?: string | null;
  name?: string;
  format?: string;
  gameSections?: string[];
}

const BASE = '/api/servers/srv-1/mod-configs';
let api: MockApi;
let disk: Record<string, Fixture>;

beforeEach(() => {
  FakeSocket.reset();
  vi.stubGlobal('WebSocket', FakeSocket);
});
afterEach(() => vi.unstubAllGlobals());

const loot = (extra: Partial<Fixture> = {}): Fixture => ({ text: LOOT, mod: 'Epic Loot', ...extra });
const fileOf = (path: string): Record<string, unknown> => {
  const entry = disk[path] as Fixture;
  return { path, name: entry.name ?? path.split('/').at(-1), mod: entry.mod ?? null, format: entry.format ?? 'ini', sizeBytes: entry.text.length, modifiedAt: '2026-01-01T00:00:00.000Z', gameSections: entry.gameSections ?? [] };
};
// the text stands in for its hash
const content = (path: string): { status?: number; body: unknown } =>
  disk[path] === undefined ? { status: 404, body: { error: { code: 'CONFIG_FILE_NOT_FOUND', message: 'x' } } } : { body: { file: fileOf(path), text: disk[path].text, version: `v:${disk[path].text}` } };
const status = (state: string): Record<string, unknown> => ({ ...offline, state });

async function open(files: Record<string, Fixture>, server: Record<string, unknown> = {}): Promise<UserEvent> {
  disk = files;
  api = mockApi({
    ...baseRoutes(serverFixture({ game: 'valheim', loader: 'vanilla', mcVersion: '', loaderVersion: null, port: 2456, ...server })),
    [`GET ${BASE}`]: () => ({ body: { files: Object.keys(disk).map(fileOf), truncated: false } }),
    [`GET ${BASE}/file`]: (call) => content(new URL(call.url, 'http://x').searchParams.get('path') ?? ''),
    [`PUT ${BASE}/file`]: (call) => {
      const { path, text, version } = call.body as { path: string; text: string; version: string };
      if (version !== `v:${disk[path]?.text}`) return { status: 409, body: { error: { code: 'CONFIG_FILE_CHANGED', message: 'x' } } };
      (disk[path] as Fixture).text = text;
      return content(path);
    },
  });
  window.history.replaceState(null, '', '/servers/srv-1/mod-settings');
  const user = userEvent.setup();
  render(<App />);
  return user;
}

const connect = (): void => act(() => FakeSocket.last.open());
const become = (state: string): void => act(() => FakeSocket.last.receive({ type: 'server.status', serverId: 'srv-1', status: status(state) }));
const rowOf = (key: string): HTMLElement => {
  const row = screen.getAllByTestId('property-row').find((candidate) => candidate.getAttribute('data-key') === key);
  if (row === undefined) throw new Error(`no row for ${key}`);
  return row;
};
const keys = (): (string | null)[] => screen.queryAllByTestId('property-row').map((row) => row.getAttribute('data-key'));
const field = (key: string): HTMLElement => within(rowOf(key)).getByLabelText(key);
const save = (): HTMLElement => screen.getByRole('button', { name: 'Save changes' });
const sent = (): unknown[] => api.callsTo(`PUT ${BASE}/file`).map((call) => (call.body as { text: string }).text);
const formShown = (): Promise<HTMLElement> => screen.findByRole('region', { name: 'Balance' });
const pick = (name: string): HTMLElement => screen.getByRole('button', { name: new RegExp(`^${name}`) });

describe('the list of files', () => {
  it('groups the files by mod, searches them and opens one', async () => {
    const user = await open({
      'cfg/other.ini': { text: '[A]\nx = 1\n' },
      'cfg/zeta.ini': { text: '[Z]\nname = z\n', mod: 'Zeta' },
      'cfg/epic.ini': loot(),
    });
    await formShown();
    const list = screen.getByRole('region', { name: 'Files' });
    expect(within(list).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Epic Loot', 'Zeta', 'Other files']);
    expect(pick('epic.ini')).toHaveAttribute('aria-current', 'true');
    const search = screen.getByRole('searchbox', { name: 'Search mod or file' });
    await user.type(search, 'ZET');
    expect(within(list).getAllByRole('heading', { level: 3 }).map((heading) => heading.textContent)).toEqual(['Zeta']);
    await user.click(pick('zeta.ini'));
    expect(await screen.findByRole('region', { name: 'Z' })).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'nothing');
    expect(screen.getByText('No mod or file matches the search.')).toBeInTheDocument();
    // the open file stays
    expect(screen.getByRole('region', { name: 'Z' })).toBeInTheDocument();
  });

  it('shows the whole path of files with the same name', async () => {
    await open({ 'config/create.ini': loot(), 'world/serverconfig/create.ini': loot(), 'config/other.ini': loot() });
    await formShown();
    expect(pick('config/create.ini')).toBeInTheDocument();
    expect(pick('world/serverconfig/create.ini')).toBeInTheDocument();
    expect(pick('other.ini')).toBeInTheDocument();
  });

  it('says why there are no files, and finds them once the server has started', async () => {
    await open({});
    expect(await screen.findByText('No settings files yet')).toBeInTheDocument();
    connect();
    disk = { 'cfg/epic.ini': loot() };
    become('starting');
    await formShown();
    expect(screen.getByText(/Stop the server to change the settings of its mods/)).toBeInTheDocument();
    expect(field('Drop Rate')).toBeDisabled();
    expect(within(rowOf('Verbose')).getByRole('switch')).toBeDisabled();
    become('offline');
    await waitFor(() => expect(field('Drop Rate')).toBeEnabled());
  });

  it('looks again with the button', async () => {
    const user = await open({});
    await screen.findByText('No settings files yet');
    disk = { 'cfg/epic.ini': loot() };
    await user.click(screen.getByRole('button', { name: 'Look for new files' }));
    await formShown();
  });
});

describe('the form', () => {
  it('shows sections, descriptions, defaults and ranges, tied to the fields', async () => {
    await open({ 'cfg/epic.ini': loot() });
    await formShown();
    expect(keys()).toEqual(['Drop Rate', 'Chest Items', 'Verbose', 'Greeting', 'Admin Password', 'Mode']);
    expect(field('Drop Rate')).toHaveValue('2.5');
    expect(field('Drop Rate')).toHaveAccessibleDescription(/How much loot falls\..*Default: 1\.5 · 0 to 10/);
    const verbose = within(rowOf('Verbose')).getByRole('switch', { name: 'Verbose' });
    expect(verbose).toHaveAttribute('aria-checked', 'false');
    expect(verbose).toHaveAccessibleDescription(/Writes more to the log\..*Default: Off/);
    expect(within(field('Mode')).getAllByRole('option').map((option) => option.textContent)).toEqual(['Easy', 'Normal', 'Hard']);
    expect(save()).toBeDisabled();
  });

  it('writes only the changed values', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    await user.clear(field('Drop Rate'));
    await user.type(field('Drop Rate'), '1,');
    expect(within(rowOf('Drop Rate')).queryByRole('alert')).not.toBeInTheDocument();
    await user.type(field('Drop Rate'), '25');
    await user.click(within(rowOf('Verbose')).getByRole('switch'));
    await user.selectOptions(field('Mode'), 'Hard');
    await user.type(field('Greeting'), ' and more ');
    expect(field('Greeting')).toHaveValue('Hello there and more ');
    expect(screen.getByText('4 changes')).toBeInTheDocument();
    await user.click(save());
    expect(await screen.findByText('Saved. The change takes effect at the next start of the server.')).toBeInTheDocument();
    expect(sent()).toEqual([LOOT.replace('Drop Rate = 2.5', 'Drop Rate = 1.25').replace('Verbose = false', 'Verbose = true').replace('Mode = Normal', 'Mode = Hard').replace('Hello there', 'Hello there and more')]);
    expect(screen.getByText('No changes')).toBeInTheDocument();
    expect(field('Greeting')).toHaveValue('Hello there and more');
  });

  it('saves what is typed also when the field was never left', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    await user.clear(field('Chest Items'));
    await user.type(field('Chest Items'), '12');
    // fireEvent leaves the focus where it is
    fireEvent.click(save());
    await screen.findByText(/^Saved\./);
    expect(sent()).toEqual([LOOT.replace('Chest Items = 3', 'Chest Items = 12')]);
  });

  it('keeps an invalid value in the field, names it and does not save it', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    await user.clear(field('Chest Items'));
    await user.type(field('Chest Items'), '1.5');
    await user.tab();
    expect(field('Chest Items')).toHaveValue('1.5');
    expect(field('Chest Items')).toBeInvalid();
    expect(field('Chest Items')).toHaveAccessibleDescription(/Enter a whole number\./);
    expect(save()).toBeDisabled();
    await user.clear(field('Drop Rate'));
    await user.type(field('Drop Rate'), '11');
    expect(within(rowOf('Drop Rate')).getByRole('alert')).toHaveTextContent('Enter a number from 0 to 10.');
    // a search does not hide what blocks saving
    await user.type(screen.getByRole('searchbox', { name: 'Search settings' }), 'greeting');
    await waitFor(() => expect(keys()).toEqual(['Drop Rate', 'Chest Items', 'Greeting']));
    await user.click(within(rowOf('Chest Items')).getByRole('button', { name: 'Undo the change of Chest Items' }));
    await user.click(within(rowOf('Drop Rate')).getByRole('button', { name: 'Undo the change of Drop Rate' }));
    expect(field('Chest Items')).toHaveValue('3');
    expect(screen.getByText('No changes')).toBeInTheDocument();
    expect(sent()).toEqual([]);
  });

  it('keeps a text field a text field after a number was entered', async () => {
    const user = await open({ 'cfg/plain.ini': { text: '[Balance]\nname = Knox\n' } });
    await formShown();
    for (const value of ['1', 'Louisville']) {
      await user.clear(field('name'));
      await user.type(field('name'), value);
      await user.tab();
      expect(field('name')).not.toHaveAttribute('aria-invalid', 'true');
    }
    await user.click(save());
    await waitFor(() => expect(sent()).toEqual(['[Balance]\nname = Louisville\n']));
  });

  it('says when a value can only be changed in the text view', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    await user.clear(field('Greeting'));
    await user.type(field('Greeting'), REFUSED);
    expect(within(rowOf('Greeting')).queryByRole('alert')).not.toBeInTheDocument();
    await user.tab();
    expect(within(rowOf('Greeting')).getByRole('alert')).toHaveTextContent('This value can only be changed in the text view.');
    expect(field('Greeting')).toHaveValue(REFUSED);
    expect(save()).toBeDisabled();
    await user.type(field('Greeting'), '!');
    expect(save()).toBeEnabled();
  });

  it('uses the default and takes a single change back, also to another spelling', async () => {
    const text = LOOT.replace('Verbose = false', 'Verbose = True');
    const user = await open({ 'cfg/epic.ini': loot({ text }) });
    await formShown();
    expect(within(rowOf('Chest Items')).queryByRole('button', { name: /Use the default/ })).not.toBeInTheDocument();
    await user.click(within(rowOf('Drop Rate')).getByRole('button', { name: 'Use the default for Drop Rate' }));
    expect(field('Drop Rate')).toHaveValue('1.5');
    await user.click(within(rowOf('Verbose')).getByRole('switch'));
    expect(screen.getByText('2 changes')).toBeInTheDocument();
    await user.click(within(rowOf('Drop Rate')).getByRole('button', { name: 'Undo the change of Drop Rate' }));
    await user.click(within(rowOf('Verbose')).getByRole('switch'));
    expect(screen.getByText('No changes')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('hides secrets, shows them on demand and does not find them by their value', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    expect(field('Admin Password')).toHaveAttribute('type', 'password');
    const search = screen.getByRole('searchbox', { name: 'Search settings' });
    await user.type(search, 'hidden-one');
    expect(await screen.findByText('No setting matches the search.')).toBeInTheDocument();
    await user.clear(search);
    await user.type(search, 'items per');
    await waitFor(() => expect(keys()).toEqual(['Chest Items']));
    await user.clear(search);
    await user.click(await screen.findByRole('button', { name: 'Admin Password: show or hide value' }));
    expect(field('Admin Password')).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('checkbox', { name: 'Only differences from the default' }));
    expect(keys()).toEqual(expect.arrayContaining(['Drop Rate', 'Greeting']));
    expect(keys()).not.toContain('Chest Items');
  });

  it('stays usable with thousands of values', async () => {
    const text = `[Big]\n${Array.from({ length: 3000 }, (_, index) => `Key${index} = word${index}`).join('\n')}\n`;
    const user = await open({ 'cfg/big.ini': { text } });
    await screen.findByRole('region', { name: 'Big' });
    expect(keys()).toHaveLength(100);
    await user.click(screen.getByRole('button', { name: 'Show 100 more' }));
    expect(keys()).toHaveLength(200);
    vi.mocked(parseConfig).mockClear();
    vi.mocked(setField).mockClear();
    await user.type(field('Key0'), 'abcdef');
    // the text is neither read nor written with every letter
    expect(parseConfig).not.toHaveBeenCalled();
    expect(setField).not.toHaveBeenCalled();
    await user.tab();
    expect(setField).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search settings' }), { target: { value: 'word2999' } });
    await waitFor(() => expect(keys()).toEqual(['Key2999']));
  });
});

describe('the text view', () => {
  it('works on the same text as the form', async () => {
    const user = await open({ 'cfg/epic.ini': loot() });
    await formShown();
    await user.clear(field('Chest Items'));
    await user.type(field('Chest Items'), '7');
    await user.click(screen.getByRole('button', { name: 'Text' }));
    const area = screen.getByLabelText<HTMLTextAreaElement>('Text of epic.ini');
    expect(area.value).toContain('Chest Items = 7');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.change(area, { target: { value: area.value.replace('Hello there', 'Bye') } });
    await user.click(screen.getByRole('button', { name: 'Form' }));
    expect(field('Greeting')).toHaveValue('Bye');
    expect(screen.getByText('2 changes')).toBeInTheDocument();
    await user.click(save());
    await screen.findByText(/^Saved\./);
    expect(sent()).toEqual([LOOT.replace('Chest Items = 3', 'Chest Items = 7').replace('Hello there', 'Bye')]);
  });

  it('is what a file without values opens with', async () => {
    const user = await open({ 'Mods/a.xml': { text: '<a/>', format: 'text' } });
    const area = await screen.findByLabelText('Text of a.xml');
    expect(screen.queryByRole('button', { name: 'Form' })).not.toBeInTheDocument();
    await user.type(area, '!');
    await user.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(sent()).toEqual(['<a/>!']));
  });
});

describe('values of the form that are not in the text', () => {
  const titled = LOOT.replace('Greeting = Hello there', 'Title = My Server');
  const text = (): HTMLTextAreaElement => screen.getByLabelText<HTMLTextAreaElement>('Text of epic.ini');
  const toView = (user: UserEvent, name: 'Form' | 'Text'): Promise<void> => user.click(screen.getByRole('button', { name }));
  const notice = (words: string): HTMLElement => {
    const found = screen.getAllByRole('status').find((status) => status.textContent.includes(words));
    if (found === undefined) throw new Error(`no notice with ${words}`);
    return found;
  };
  const hasNotice = (): boolean => screen.queryAllByText(/^(?:Not in the text yet|Still not saved from the form)$/).length > 0;
  // one value the text cannot take, one that is invalid and one that is fine
  async function typed(files: Record<string, Fixture> = { 'cfg/epic.ini': loot({ text: titled }) }): Promise<UserEvent> {
    const user = await open(files);
    await formShown();
    await user.clear(field('Title'));
    await user.type(field('Title'), REFUSED);
    await user.clear(field('Drop Rate'));
    await user.type(field('Drop Rate'), '99');
    await user.clear(field('Chest Items'));
    await user.type(field('Chest Items'), '7');
    await toView(user, 'Text');
    return user;
  }

  it('are named in the text view, block saving and are back in the form', async () => {
    const user = await typed();
    expect(notice('Not in the text yet')).toHaveTextContent(/Balance › Drop Rate: 99.*General › Title: My "best" Server/);
    expect(notice('Not in the text yet')).not.toHaveTextContent('Chest Items');
    expect(text().value).toContain('Chest Items = 7');
    expect(save()).toBeDisabled();
    expect(screen.getByText(/^Saving waits for the values/)).toBeInTheDocument();
    text().focus();
    await user.keyboard('{Control>}s{/Control}');
    expect(sent()).toEqual([]);
    await toView(user, 'Form');
    expect(hasNotice()).toBe(false);
    expect(field('Title')).toHaveValue(REFUSED);
    expect(within(rowOf('Title')).getByRole('alert')).toHaveTextContent('This value can only be changed in the text view.');
    expect(field('Drop Rate')).toHaveValue('99');
    expect(within(rowOf('Drop Rate')).getByRole('alert')).toHaveTextContent('Enter a number from 0 to 10.');
    expect(screen.getByText('3 changes')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('are asked about before the page is left', async () => {
    const user = await open({ 'cfg/epic.ini': loot({ text: titled }) });
    await formShown();
    await user.clear(field('Title'));
    await user.type(field('Title'), REFUSED);
    await toView(user, 'Text');
    expect(text().value).toBe(titled.replaceAll('\r\n', '\n'));
    await user.click(screen.getByRole('link', { name: 'Console' }));
    expect(await screen.findByRole('dialog', { name: 'Discard the changes?' })).toBeInTheDocument();
    expect(window.location.pathname).toBe('/servers/srv-1/mod-settings');
  });

  it('stay readable after the text was changed, also when it is saved, until the list is hidden', async () => {
    const user = await typed();
    const before = text().value;
    fireEvent.change(text(), { target: { value: before.replace('Title = My Server', 'Title = By hand') } });
    expect(notice('Still not saved from the form')).toHaveTextContent(/Drop Rate: 99.*Title: My "best" Server/);
    expect(screen.queryByText('Not in the text yet')).not.toBeInTheDocument();
    await user.click(save());
    await screen.findByText(/^Saved\./);
    expect(sent()).toEqual([titled.replace('Chest Items = 3', 'Chest Items = 7').replace('Title = My Server', 'Title = By hand')]);
    expect(notice('Still not saved from the form')).toHaveTextContent('Drop Rate: 99');
    // the file is read again and has another content
    connect();
    (disk['cfg/epic.ini'] as Fixture).text = titled.replace('Drop Rate = 2.5', 'Drop Rate = 5');
    become('starting');
    await waitFor(() => expect(text().value).toContain('Drop Rate = 5'));
    expect(notice('Still not saved from the form')).toHaveTextContent('Drop Rate: 99');
    await toView(user, 'Form');
    expect(field('Drop Rate')).toHaveValue('5');
    await user.click(screen.getByRole('button', { name: 'Hide this list' }));
    expect(hasNotice()).toBe(false);
  });

  it('are named without what was typed when they are secret', async () => {
    const user = await open({ 'cfg/epic.ini': loot({ text: titled.replace('Title = My Server', 'Server Password = old') }) });
    await formShown();
    const input = within(rowOf('Server Password')).getByLabelText('Server Password');
    await user.clear(input);
    await user.type(input, REFUSED);
    await toView(user, 'Text');
    expect(notice('Not in the text yet')).toHaveTextContent('General › Server Password: (not shown, as it is secret)');
    expect(notice('Not in the text yet')).not.toHaveTextContent(REFUSED);
    fireEvent.change(text(), { target: { value: `${text().value}x` } });
    await toView(user, 'Form');
    expect(notice('Still not saved from the form')).toHaveTextContent('Server Password: (not shown, as it is secret)');
    expect(notice('Still not saved from the form')).not.toHaveTextContent(REFUSED);
  });

  it('come back when a change of the text is taken back', async () => {
    const user = await typed();
    const before = text().value;
    fireEvent.change(text(), { target: { value: `${before}x` } });
    expect(save()).toBeEnabled();
    fireEvent.change(text(), { target: { value: before } });
    expect(notice('Not in the text yet')).toHaveTextContent('Title: My "best" Server');
    expect(save()).toBeDisabled();
    await toView(user, 'Form');
    expect(field('Title')).toHaveValue(REFUSED);
  });

  it('survive another content on the disk, and go when the file is loaded again or the changes are discarded', async () => {
    const user = await typed();
    connect();
    (disk['cfg/epic.ini'] as Fixture).text = titled.replace('Drop Rate = 2.5', 'Drop Rate = 5');
    const reads = api.callsTo(`GET ${BASE}/file`).length;
    become('starting');
    become('offline');
    await waitFor(() => expect(api.callsTo(`GET ${BASE}/file`).length).toBeGreaterThan(reads));
    expect(notice('Not in the text yet')).toHaveTextContent('Title: My "best" Server');
    fireEvent.change(text(), { target: { value: `${text().value}x` } });
    await user.click(save());
    await user.click(await screen.findByRole('button', { name: 'Load the file again' }));
    await waitFor(() => expect(text().value).toContain('Drop Rate = 5'));
    expect(hasNotice()).toBe(false);
    await toView(user, 'Form');
    await user.clear(field('Title'));
    await user.type(field('Title'), REFUSED);
    await toView(user, 'Text');
    await user.click(screen.getByRole('button', { name: 'Discard' }));
    expect(hasNotice()).toBe(false);
    await toView(user, 'Form');
    expect(field('Title')).toHaveValue('My Server');
  });

  it('are neither an endless list nor endless values', async () => {
    const keysOf = Array.from({ length: 7 }, (_, index) => `Count${index}`);
    const user = await open({ 'cfg/epic.ini': { text: `[Balance]\n${keysOf.map((key) => `# Setting type: Int32\n${key} = 1`).join('\n')}\n` } });
    await formShown();
    for (const key of keysOf) fireEvent.change(field(key), { target: { value: 'x'.repeat(300) } });
    await toView(user, 'Text');
    const items = within(notice('Not in the text yet')).getAllByRole('listitem');
    expect(items).toHaveLength(6);
    expect(items[0]).toHaveTextContent(new RegExp(`Count0: x{200}…$`));
    expect(items[5]).toHaveTextContent('and 2 more');
  });
});

describe('sections of the game', () => {
  const ini = '[ServerSettings]\nXPMultiplier = 2\n';
  const file = (text: string): Record<string, Fixture> => ({ 'Config/GameUserSettings.ini': { text, gameSections: ['ServerSettings', '/Script/*'] } });

  it('are not in the form', async () => {
    await open(file(`${ini}[/script/engine.x]\nA = 1\n[MyMod]\nPower = 5\n`), { game: 'ark' });
    await screen.findByRole('region', { name: 'MyMod' });
    expect(keys()).toEqual(['Power']);
    expect(within(screen.getByRole('region', { name: 'GameUserSettings.ini' })).getByRole('link', { name: 'Settings files' })).toHaveAttribute('href', '/servers/srv-1/files');
  });

  it('explains how a mod of ARK is set up when none has a section yet', async () => {
    const user = await open(file(ini), { game: 'ark' });
    const area = await screen.findByLabelText<HTMLTextAreaElement>('Text of GameUserSettings.ini');
    expect(screen.getByText(/Mods of ARK are set up with a section of their own/)).toBeInTheDocument();
    fireEvent.change(area, { target: { value: `${ini}[MyMod]\nPower = 5\n` } });
    await user.click(screen.getByRole('button', { name: 'Form' }));
    expect(keys()).toEqual(['Power']);
    expect(screen.queryByText(/Mods of ARK are set up/)).not.toBeInTheDocument();
  });
});

describe('unsaved changes', () => {
  const two = (): Record<string, Fixture> => ({ 'cfg/epic.ini': loot(), 'cfg/zeta.ini': { text: '[Z]\nname = z\n', mod: 'Zeta' } });

  it('are asked about before another file or page is opened', async () => {
    const user = await open(two());
    await formShown();
    await user.click(within(rowOf('Verbose')).getByRole('switch'));
    await user.click(pick('zeta.ini'));
    const dialog = await screen.findByRole('dialog', { name: 'Discard the changes?' });
    expect(dialog).toHaveTextContent('epic.ini has changes');
    await user.click(within(dialog).getByRole('button', { name: 'Keep editing' }));
    expect(within(rowOf('Verbose')).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
    await user.click(screen.getByRole('link', { name: 'Console' }));
    expect(window.location.pathname).toBe('/servers/srv-1/mod-settings');
    await user.click(await screen.findByRole('button', { name: 'Keep editing' }));
    await user.click(pick('zeta.ini'));
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }));
    expect(await screen.findByRole('region', { name: 'Z' })).toBeInTheDocument();
    expect(screen.getByText('No changes')).toBeInTheDocument();
  });

  it('survive a change of the state and of the list, and then the file that changed on the disk is offered', async () => {
    const user = await open(two());
    await formShown();
    connect();
    await user.clear(field('Chest Items'));
    await user.type(field('Chest Items'), '9');
    const lists = (): number => api.calls.filter((call) => call.url === BASE).length;
    const before = lists();
    disk = { 'cfg/aaa.ini': { text: '[A]\nx = y\n', mod: 'Aaa' }, 'cfg/epic.ini': loot({ text: LOOT.replace('Drop Rate = 2.5', 'Drop Rate = 5') }) };
    become('online');
    await waitFor(() => expect(lists()).toBe(before + 1));
    expect(await screen.findByRole('heading', { level: 3, name: 'Aaa' })).toBeInTheDocument();
    expect(field('Chest Items')).toHaveValue('9');
    expect(save()).toBeDisabled();
    become('offline');
    await waitFor(() => expect(lists()).toBe(before + 2));
    expect(field('Chest Items')).toHaveValue('9');
    expect(field('Drop Rate')).toHaveValue('2.5');
    await user.click(save());
    expect(await screen.findByText(/The file has changed on the disk/)).toBeInTheDocument();
    expect(field('Chest Items')).toHaveValue('9');
    await user.click(screen.getByRole('button', { name: 'Load the file again' }));
    await waitFor(() => expect(field('Drop Rate')).toHaveValue('5'));
    expect(field('Chest Items')).toHaveValue('3');
    expect(screen.queryByText(/The file has changed on the disk/)).not.toBeInTheDocument();
  });

  it('stay when the open file is gone from the list', async () => {
    const user = await open(two());
    await formShown();
    await user.click(within(rowOf('Verbose')).getByRole('switch'));
    disk = {};
    await user.click(screen.getByRole('button', { name: 'Look for new files' }));
    expect(await screen.findByText('The server has no settings files of mods any more.')).toBeInTheDocument();
    expect(within(rowOf('Verbose')).getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('do not hinder a file without any from showing its new content', async () => {
    await open(two());
    await formShown();
    connect();
    (disk['cfg/epic.ini'] as Fixture).text = LOOT.replace('Drop Rate = 2.5', 'Drop Rate = 5');
    become('starting');
    await waitFor(() => expect(field('Drop Rate')).toHaveValue('5'));
  });
});

describe('servers without mods', () => {
  it('explains it for the servers of Mojang and of Terraria', async () => {
    await open({}, { game: 'minecraft', loader: 'vanilla' });
    expect(await screen.findByText('Vanilla servers have no mods or plugins')).toBeInTheDocument();
    expect(api.callsTo(`GET ${BASE}`)).toHaveLength(0);
  });

  it('points to tModLoader', async () => {
    await open({}, { game: 'terraria', gameSettings: JSON.stringify({ program: 'vanilla' }) });
    expect(await screen.findByText('Mods need tModLoader')).toBeInTheDocument();
    expect(api.callsTo(`GET ${BASE}`)).toHaveLength(0);
  });
});
