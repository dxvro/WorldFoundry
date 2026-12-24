import { describe, expect, it } from 'vitest';
import { checkValue, type ConfigField, type ModConfigFormat, parseConfig, setField } from './index';
import { BEPINEX, FORGE, JSON5, NEOFORGE, PAPER, PROPERTIES, SAMPLES, SANDBOX, SML, TMODLOADER, UNREAL } from './testSamples';

const pathOf = (field: ConfigField): string => [...field.section, field.key].join('/');

function fieldOf(format: ModConfigFormat, text: string, path: string, index = 0): ConfigField {
  const field = parseConfig(format, text).fields.filter((candidate) => pathOf(candidate) === path)[index];
  if (field === undefined) throw new Error(`No field ${path}`);
  return field;
}

const set = (format: ModConfigFormat, text: string, path: string, value: string, index = 0): string | null => setField(format, text, fieldOf(format, text, path, index).id, value);
const valuesOf = (format: ModConfigFormat, text: string): Record<string, string> => Object.fromEntries(parseConfig(format, text).fields.map((field) => [pathOf(field), field.value]));

// The text of the file with one place replaced, which must be there exactly once
function replaced(text: string, from: string, to: string): string {
  expect(text.split(from)).toHaveLength(2);
  return text.replace(from, () => to);
}

// Another valid value that needs no other quotes than the old one
function otherValue(field: ConfigField): string {
  switch (field.kind) {
    case 'boolean':
      return field.value === 'true' ? 'false' : 'true';
    case 'choice':
      return field.options?.find((option) => option !== field.value) ?? '';
    case 'integer':
      return field.value === '7' ? '8' : '7';
    case 'decimal':
      return '0.75';
    case 'text':
      return 'new#1 \\ value';
  }
}

describe.each(SAMPLES)('changing a file of %s', (_name, format, sample) => {
  const variants: [string, string][] = [
    ['LF', sample],
    ['CRLF', sample.replaceAll('\n', '\r\n')],
    ['no line ending at the end', sample.trimEnd()],
    ['a byte order mark', `\uFEFF${sample}`],
  ];

  it.each(variants)('changes every value on its own and back again: %s', (_variant, text) => {
    const before = parseConfig(format, text);
    expect(before.problem).toBeNull();
    expect(before.fields).toHaveLength(parseConfig(format, sample).fields.length);
    expect(new Set(before.fields.map((field) => field.id)).size).toBe(before.fields.length);
    before.fields.forEach((field, index) => {
      const value = otherValue(field);
      expect(checkValue(field, value), field.id).toBeNull();
      const changed = setField(format, text, field.id, value);
      if (changed === null) throw new Error(`${field.id} cannot be changed`);
      expect(changed).not.toBe(text);
      // one place of one line is different
      const lines = text.split('\n');
      const changedLines = changed.split('\n');
      expect(changedLines).toHaveLength(lines.length);
      expect(changedLines.filter((line, at) => line !== lines[at])).toHaveLength(1);
      const after = parseConfig(format, changed);
      expect(after).toEqual({ ...before, fields: before.fields.map((old, at) => (at === index ? { ...old, value } : old)) });
      expect(setField(format, changed, field.id, field.value)).toBe(text);
    });
  });

  it('refuses line breaks and unknown fields and leaves the text alone without a change', () => {
    for (const field of parseConfig(format, sample).fields) {
      expect(setField(format, sample, field.id, 'a\nb')).toBeNull();
      expect(setField(format, sample, field.id, 'a\rb')).toBeNull();
      expect(setField(format, sample, field.id, field.value)).toBe(sample);
    }
    expect(setField(format, sample, 'missing', '1')).toBeNull();
  });

  it('keeps every character of a text or refuses it', () => {
    const texts = ['"', "'", '\\', '\\n', '#', ' # x', '//', '--', '=', ':', 'a: b', '- a', '[x]', '{x}', 'ä€😀', '\u2028', '\t', 'x\u0001', '__proto__', 'true', 'yes', '~', '1.20', '007', '12:30', '', ' a ', '"a"', "it's \"b\"", '${x}$&'];
    for (const field of parseConfig(format, sample).fields.filter(({ kind }) => kind === 'text')) {
      for (const value of texts) {
        const changed = setField(format, sample, field.id, value);
        if (changed !== null) expect(parseConfig(format, changed).fields.find(({ id }) => id === field.id)?.value, `${field.id} ${value}`).toBe(value);
        // formats with quotes can hold everything
        else expect(['ini', 'forge', 'properties'], `${field.id} ${value}`).toContain(format);
      }
    }
  });
});

describe('ini', () => {
  it('reads what BepInEx writes above a setting', () => {
    expect(fieldOf('ini', BEPINEX, '2 - Chests/Rows')).toEqual({
      id: '["2 - Chests"]"Rows"',
      section: ['2 - Chests'],
      key: 'Rows',
      description: 'Rows of a wooden chest.',
      kind: 'integer',
      value: '4',
      default: '2',
      min: 1,
      max: 20,
      secret: false,
    });
    expect(fieldOf('ini', BEPINEX, '1 - General/Lock Configuration')).toMatchObject({ kind: 'choice', options: ['Off', 'On'], default: 'On' });
    // the type says that it takes fractions, not the value 10
    expect(fieldOf('ini', BEPINEX, '1 - General/Range')).toMatchObject({ kind: 'decimal', value: '10', max: 50.5, description: 'How far a chest is searched, in meters.\nZero turns it off.' });
    expect(set('ini', BEPINEX, '1 - General/Range', '12')).toBe(replaced(BEPINEX, '\nRange = 10', '\nRange = 12'));
    expect(fieldOf('ini', BEPINEX, '1 - General/Show Hints')).toMatchObject({ kind: 'boolean', value: 'true', default: 'false' });
  });

  it('keeps flags and texts of BepInEx as they stand in the file', () => {
    const places = fieldOf('ini', BEPINEX, '2 - Chests/Places');
    expect(places).toMatchObject({ kind: 'text', value: 'House, Cart' });
    expect(places.description).toContain('Acceptable values: None, House, Ship, Cart');
    expect(fieldOf('ini', BEPINEX, '2 - Chests/Message').value).toBe('Say "hi" # C:\\\\chests \\n ok');
    expect(set('ini', BEPINEX, '2 - Chests/Message', '"a"')).toBe(replaced(BEPINEX, 'Say "hi" # C:\\\\chests \\n ok', '"a"'));
    expect(set('ini', BEPINEX, '2 - Chests/Webhook Url', 'https://x/?a=b')).toBe(replaced(BEPINEX, 'Webhook Url = ', 'Webhook Url = https://x/?a=b'));
  });

  it('offers a choice for a switch that has something else', () => {
    const text = '# Setting type: Boolean\n# Default value: true\nA = maybe\n';
    expect(fieldOf('ini', text, 'A')).toMatchObject({ kind: 'choice', options: ['true', 'false'], value: 'maybe', default: 'true' });
    expect(set('ini', text, 'A', 'true')).toBe(text.replace('maybe', 'true'));
  });

  it('knows the limits of whole numbers of .NET', () => {
    expect(fieldOf('ini', '# Setting type: Byte\nA = 1\n', 'A')).toMatchObject({ kind: 'integer', min: 0, max: 255 });
    expect(fieldOf('ini', '# Setting type: UInt32\nA = 1\n', 'A').min).toBe(0);
  });

  it('tells repeated keys and sections apart and keeps the spelling of booleans', () => {
    expect(set('ini', UNREAL, 'StructuresPlus/Item', '(Name="c")', 1)).toBe(replaced(UNREAL, '(Name="b",Count=2)', '(Name="c")'));
    expect(set('ini', UNREAL, 'StructuresPlus/PickupRadius', '10', 1)).toBe(replaced(UNREAL, 'PickupRadius=9', 'PickupRadius=10'));
    expect(set('ini', UNREAL, 'StructuresPlus/AllowPickup', 'false')).toBe(replaced(UNREAL, 'AllowPickup=True', 'AllowPickup=False'));
    expect(set('ini', 'A=TRUE', 'A', 'false')).toBe('A=FALSE');
    expect(set('ini', 'A=false', 'A', 'true')).toBe('A=true');
  });

  it('takes the quotes around a text off and leaves them in the file', () => {
    expect(fieldOf('ini', 'A = "b # c"  \n', 'A')).toMatchObject({ value: 'b # c', kind: 'text' });
    expect(set('ini', 'A = "5"  \n', 'A', 'x')).toBe('A = "x"  \n');
    expect(set('ini', 'A = "5"', 'A', 'x"y')).toBeNull();
  });

  it('refuses what the file would lose', () => {
    expect(set('ini', 'A=b', 'A', ' x ')).toBeNull();
    expect(set('ini', 'A=b', 'A', '"x"')).toBeNull();
    expect(set('ini', 'A="b"', 'A', ' x ')).toBe('A=" x "');
    // without types any text may follow, also one that looks like something else
    expect(set('ini', 'A=b', 'A', 'True')).toBe('A=True');
    expect(set('ini', 'A=5', 'A', 'b')).toBe('A=b');
  });

  it('lets a guessed number take fractions when its name says so, and keeps a fraction one', () => {
    expect(fieldOf('ini', 'XPMultiplier=1\nPort=1\n', 'XPMultiplier').kind).toBe('decimal');
    expect(fieldOf('ini', 'XPMultiplier=1\nPort=1\n', 'Port').kind).toBe('integer');
    expect(set('ini', 'Size=1.5\n', 'Size', '2')).toBe('Size=2.0\n');
    expect(fieldOf('ini', 'Id=007\n', 'Id').kind).toBe('text');
  });

  it('leaves lines without a meaning alone', () => {
    const text = '[broken\nno value\n=5\nA=1\n// B=2\n;C=3\n[D] ; note\nE=\n';
    expect(valuesOf('ini', text)).toEqual({ A: '1', 'D/E': '' });
    expect(set('ini', text, 'D/E', '4')).toBe(replaced(text, 'E=', 'E=4'));
  });
});

describe('toml', () => {
  it('reads the comments of Forge and NeoForge', () => {
    expect(fieldOf('toml', NEOFORGE, 'general/maxMachines')).toMatchObject({ kind: 'integer', min: 1, max: 256, default: '16', description: 'How many machines may run at once.' });
    expect(fieldOf('toml', NEOFORGE, 'general/burnTime')).toMatchObject({ min: 0, description: '' });
    expect(fieldOf('toml', NEOFORGE, 'general/burnTime').max).toBeUndefined();
    expect(fieldOf('toml', '#Range: < 5\na = 1', 'a')).toMatchObject({ max: 5 });
    expect(fieldOf('toml', NEOFORGE, 'general/look')).toMatchObject({ kind: 'choice', options: ['PLAIN', 'FANCY', 'NONE'] });
    expect(fieldOf('toml', '# Default: "x"\na = "y"', 'a').default).toBe('x');
  });

  it('knows tables, dotted and quoted keys and arrays of tables', () => {
    expect(valuesOf('toml', NEOFORGE)).toMatchObject({
      'general/deep section/more/path': 'C:\\mods\\"x"',
      'general/deep section/more/text': 'a "quoted" \\ text # no comment',
      'rules/#1/name': 'first',
      'rules/#1/limits/max': '5',
      'rules/#2/name': 'second',
      'rules/#2/extra/name': 'third',
    });
    // two arrays, a date, a mask, an inline table with one, and the long text
    expect(parseConfig('toml', NEOFORGE).textOnly).toBe(5);
  });

  it('keeps the type and the quotes', () => {
    expect(set('toml', NEOFORGE, 'general/speed', '2')).toBe(replaced(NEOFORGE, 'speed = 1.5', 'speed = 2.0'));
    expect(set('toml', NEOFORGE, 'general/maxMachines', '1.5')).toBeNull();
    expect(set('toml', NEOFORGE, 'general/enabled', 'yes')).toBeNull();
    expect(set('toml', "a = 'x' # y", 'a', 'C:\\')).toBe("a = 'C:\\' # y");
    expect(set('toml', "a = 'x' # y", 'a', "it's")).toBe('a = "it\'s" # y');
    expect(fieldOf('toml', 'a = "5"', 'a')).toMatchObject({ kind: 'text', value: '5' });
    expect(set('toml', 'a = "x"', 'a', 'tab\t\u007f')).toBe('a = "tab\\t\\u007f"');
  });

  it('does not give the comments inside of an array to the next key', () => {
    expect(fieldOf('toml', 'a = [\n 1, # one\n # two\n 2 ]\nb = 1\n', 'b').description).toBe('');
  });

  it('names the line of the damage', () => {
    const cases: [string, number][] = [
      ['a = 1\nb = \n', 2],
      ['a = 1\nb = "x\nc = 2', 2],
      ['a = 1\n\n[b\nc = 2', 3],
      ['a = 1 b = 2', 1],
      ['a = [1, 2\nb = 3', 1],
      ['a = 1\na = 2', 2],
      ['[a]\n[b]\n[a]', 3],
      ['a = "\\q"', 1],
      ['a = """x', 1],
      ['just words', 1],
      ['a = maybe', 1],
    ];
    for (const [text, line] of cases) expect(parseConfig('toml', text), text).toEqual({ fields: [], textOnly: 0, problem: { line } });
  });
});

describe('json', () => {
  it('reads JSON5 with its comments', () => {
    expect(fieldOf('json', JSON5, 'wolves')).toMatchObject({ kind: 'integer', description: 'How many wolves there are' });
    expect(fieldOf('json', JSON5, 'pack name')).toMatchObject({ value: 'Tom\'s "pack"', description: 'The name\nof the pack' });
    expect(fieldOf('json', JSON5, 'nested/scale')).toMatchObject({ value: '1.50', description: 'default size' });
    expect(valuesOf('json', JSON5)).toMatchObject({ 'nested/big': '12345678901234567890', 'spawns/#2/biome': 'snow // no comment' });
    // hex, .5, +1, null, the plain list, and the 7 between the objects
    expect(parseConfig('json', JSON5).textOnly).toBe(6);
  });

  it('keeps texts texts, quotes and digits', () => {
    expect(fieldOf('json', '{"a": "\\u00e4\\/\\x41"}', 'a').value).toBe('ä/A');
    expect(fieldOf('json', TMODLOADER, 'Title').kind).toBe('text');
    expect(set('json', TMODLOADER, 'Title', '6')).toBe(replaced(TMODLOADER, '"5"', '"6"'));
    expect(set('json', JSON5, 'pack name', 'a\\"\'')).toBe(replaced(JSON5, "'Tom\\'s \"pack\"'", "'a\\\\\"\\''"));
    expect(set('json', JSON5, 'nested/big', '12345678901234567891')).toBe(replaced(JSON5, '12345678901234567890', '12345678901234567891'));
    expect(set('json', SML, 'General/Multiplier', '2')).toBe(replaced(SML, '1.5', '2.0'));
    expect(set('json', SML, 'General/EnableLogs', 'maybe')).toBeNull();
    expect(set('json', TMODLOADER, 'SpawnRate', '1.5')).toBeNull();
    expect(set('json', TMODLOADER, 'SpawnRate', '"x"')).toBeNull();
    expect(fieldOf('json', SML, 'General/ApiKey').secret).toBe(true);
  });

  it('keeps the ids of repeated names and of lists while values change', () => {
    const text = '{"a":1,"a":2,"l":[{"n":"x"},{"n":"y"}]}';
    const ids = (source: string): string[] => parseConfig('json', source).fields.map((field) => field.id);
    expect(set('json', text, 'a', '3', 1)).toBe('{"a":1,"a":3,"l":[{"n":"x"},{"n":"y"}]}');
    const changed = set('json', text, 'l/#1/n', 'y') ?? '';
    expect(changed).toBe('{"a":1,"a":2,"l":[{"n":"y"},{"n":"y"}]}');
    expect(ids(changed)).toEqual(ids(text));
  });

  it('names the line of the damage', () => {
    const cases: [string, number][] = [
      ['{\n"a": 1\n"b": 2}', 3],
      ['{\n"a": 1,\n', 3],
      ['{"a": "x\n"}', 1],
      ['{"a": 1}}', 1],
      ['{"a": 1]', 1],
      ['{,}', 1],
      ['{"a" 1}', 1],
      ['{"a": tru}', 1],
      ['{"a": 1} /* open', 1],
      ['{"a": "\\u12"}', 1],
    ];
    for (const [text, line] of cases) expect(parseConfig('json', text), text).toEqual({ fields: [], textOnly: 0, problem: { line } });
  });

  it('has nothing to show for plain values and lists', () => {
    for (const text of ['5', '"x"', '[1, 2]', '[]']) expect(parseConfig('json', text)).toEqual({ fields: [], textOnly: 1, problem: null });
    expect(valuesOf('json', '[{"a": 1}]')).toEqual({ '#1/a': '1' });
  });
});

describe('yaml', () => {
  it('reads the config of a Paper plugin', () => {
    expect(fieldOf('yaml', PAPER, 'language').description).toBe('Language of all messages');
    expect(fieldOf('yaml', PAPER, 'database/type').description).toBe('Where the data goes\nmysql or sqlite');
    expect(fieldOf('yaml', PAPER, 'rewards/#1/money')).toMatchObject({ value: '100', description: 'Money for it' });
    expect(fieldOf('yaml', PAPER, 'database/password')).toMatchObject({ value: "it's # secret", secret: true });
    expect(valuesOf('yaml', PAPER)).toMatchObject({ 'homes/limits/title': 'Big home', 'homes/colon': 'a:b', 12: 'number as a name' });
    // the time, the empty value, both lists, the block text, the list of the reward, the anchor, the alias and the tag
    expect(parseConfig('yaml', PAPER).textOnly).toBe(9);
  });

  it('quotes a text that would become something else', () => {
    const cases: [string, string][] = [
      ['de', 'de'],
      ['true', "'true'"],
      ['no', "'no'"],
      ['5', "'5'"],
      ['1.5', "'1.5'"],
      ['12:30', "'12:30'"],
      ['2026-12-24', "'2026-12-24'"],
      ['~', "'~'"],
      ['', "''"],
      ['a: b', "'a: b'"],
      ['a #b', "'a #b'"],
      ['a#b', 'a#b'],
      ['&a!', "'&a!'"],
      ["it's", "it's"],
      ["'tis", "'''tis'"],
      ['- a', "'- a'"],
      ['-a', '-a'],
      ['a, b', 'a, b'],
      ['x\u0001', '"x\\u0001"'],
      ['1.20.4', '1.20.4'],
      ['0x1F', "'0x1F'"],
    ];
    for (const [value, raw] of cases) expect(set('yaml', PAPER, 'language', value), value).toBe(replaced(PAPER, 'language: en', `language: ${raw}`));
    // in braces a comma ends the value
    expect(set('yaml', PAPER, 'homes/limits/title', 'a, b')).toBe(replaced(PAPER, 'title: Big home', "title: 'a, b'"));
  });

  it('keeps the words of booleans and the type of numbers', () => {
    expect(set('yaml', PAPER, 'homes/enabled', 'false')).toBe(replaced(PAPER, 'enabled: yes', 'enabled: no'));
    expect(set('yaml', 'a: On', 'a', 'false')).toBe('a: Off');
    expect(set('yaml', 'a: False', 'a', 'true')).toBe('a: True');
    expect(set('yaml', PAPER, 'database/timeout', '3')).toBe(replaced(PAPER, 'timeout: 2.5', 'timeout: 3.0'));
    expect(set('yaml', PAPER, 'database/pool-size', '2.5')).toBeNull();
    expect(set('yaml', PAPER, 'rate', '1.5')).toBe(replaced(PAPER, 'rate: 1', 'rate: 1.5'));
    expect(set('yaml', PAPER, 'rate', '2')).toBe(replaced(PAPER, 'rate: 1', 'rate: 2'));
    expect(fieldOf('yaml', 'a: "yes"\nb: \'5\'', 'a').kind).toBe('text');
  });

  it('has no fields for several documents and an empty file', () => {
    expect(parseConfig('yaml', 'a: 1\n---\nb: 2\n')).toEqual({ fields: [], textOnly: 0, problem: null });
    expect(parseConfig('yaml', '# nothing\n')).toEqual({ fields: [], textOnly: 0, problem: null });
    expect(valuesOf('yaml', '---\na: 1\n')).toEqual({ a: '1' });
  });

  it('names the line of the damage', () => {
    expect(parseConfig('yaml', 'a: 1\nb: "x\nc: 2\n').problem?.line).toBeGreaterThanOrEqual(2);
    expect(parseConfig('yaml', 'a: 1\n\tb: 2\n').problem).toEqual({ line: 2 });
    expect(parseConfig('yaml', 'a: 1\nb: [1, 2\nc: 3\n').problem).not.toBeNull();
  });
});

describe('properties', () => {
  it('reads separators, escapes and comments', () => {
    expect(valuesOf('properties', PROPERTIES)).toEqual({
      'view-distance': '10',
      motd: '§aHi: \\o/',
      spaced: 'value with spaces',
      url: 'http://example.org',
      'rcon.password': '',
      pvp: 'true',
      'key with=signs': 'x',
      last: '1.25',
    });
    expect(parseConfig('properties', PROPERTIES).textOnly).toBe(1);
    expect(fieldOf('properties', PROPERTIES, 'view-distance').description).toBe('How far you see');
    expect(fieldOf('properties', PROPERTIES, 'rcon.password')).toMatchObject({ secret: true, description: 'Password of the console' });
  });

  it('writes escapes the way the file does', () => {
    expect(set('properties', PROPERTIES, 'spaced', 'a:ä')).toBe(replaced(PROPERTIES, 'value with spaces', 'a\\:\\u00e4'));
    expect(set('properties', 'a=ü\nb=x', 'b', 'http://ö')).toBe('a=ü\nb=http://ö');
    expect(set('properties', 'a=b', 'a', ' C:\\x')).toBe('a=\\ C:\\\\x');
    expect(set('properties', PROPERTIES, 'pvp', 'false')).toBe(replaced(PROPERTIES, 'TRUE', 'FALSE'));
    expect(set('properties', 'a\nb=1', 'a', '5')).toBe('a=5\nb=1');
  });

  it('leaves a broken escape to the text view', () => {
    expect(parseConfig('properties', 'a=C:\\users\nb=1')).toMatchObject({ textOnly: 1, fields: [{ key: 'b' }] });
  });
});

describe('forge', () => {
  it('reads types, categories and the hints at the end of the comments', () => {
    expect(fieldOf('forge', FORGE, 'general/energyPerTick')).toMatchObject({ kind: 'integer', min: 0, max: 1000, default: '20', description: 'Energy per tick\nSecond line' });
    expect(fieldOf('forge', FORGE, 'general/enabled')).toMatchObject({ kind: 'boolean', default: 'true', description: 'Turns the mod on' });
    expect(fieldOf('forge', FORGE, 'general/size')).toMatchObject({ kind: 'decimal', max: 1 });
    expect(valuesOf('forge', FORGE)).toMatchObject({ 'general/inner part/energyPerTick': '5', 'world/energyPerTick': '7', 'general/a name': ' text = with spaces ' });
    expect(parseConfig('forge', FORGE).textOnly).toBe(2);
  });

  it('changes a value in its category only', () => {
    expect(set('forge', FORGE, 'world/energyPerTick', '8')).toBe(replaced(FORGE, 'energyPerTick=7', 'energyPerTick=8'));
    expect(set('forge', FORGE, 'general/empty', 'x')).toBe(replaced(FORGE, 'S:empty=', 'S:empty=x'));
    expect(set('forge', FORGE, 'general/size', '1')).toBe(replaced(FORGE, 'D:size=0.5', 'D:size=1'));
  });

  it('names the line of the damage, but takes files of other mods as they are', () => {
    expect(parseConfig('forge', 'a {\n  b {\n  }\n').problem).toEqual({ line: 1 });
    expect(parseConfig('forge', 'a {\n}\n}\n').problem).toEqual({ line: 3 });
    expect(parseConfig('forge', 'a {\n  S:x <\n  b\n}\n').problem).toEqual({ line: 2 });
    expect(valuesOf('forge', '~CONFIG_VERSION: 2\nwords\nx = 5\n')).toEqual({ x: '5' });
  });
});

describe('lua', () => {
  it('reads SandboxVars', () => {
    const zombies = fieldOf('lua', SANDBOX, 'SandboxVars/Zombies');
    expect(zombies.kind).toBe('integer');
    expect(zombies.description).toContain('Default = Normal\n1 = Insane\n2 = Very High');
    expect(fieldOf('lua', SANDBOX, 'SandboxVars/SpeedFactor')).toMatchObject({ kind: 'decimal', min: 0, max: 4, default: '1.00', description: '' });
    expect(fieldOf('lua', SANDBOX, 'SandboxVars/ExampleMod/Items')).toMatchObject({ min: 1, max: 100, default: '10', description: 'Items per crate' });
    expect(fieldOf('lua', SANDBOX, 'SandboxVars/ExampleMod/Names')).toMatchObject({ value: 'a,b -- c', description: 'by comma' });
    expect(fieldOf('lua', SANDBOX, 'SandboxVars/ExampleMod/Next')).toMatchObject({ value: '-1', description: '' });
    // the list and nil
    expect(parseConfig('lua', SANDBOX).textOnly).toBe(2);
  });

  it('writes numbers and texts in the style of the file', () => {
    expect(set('lua', SANDBOX, 'SandboxVars/SpeedFactor', '2')).toBe(replaced(SANDBOX, 'SpeedFactor = 1.0', 'SpeedFactor = 2'));
    expect(set('lua', 'a = 1.5', 'a', '2')).toBe('a = 2.0');
    expect(set('lua', SANDBOX, 'SandboxVars/ZombieLore/Odd name', 'a\'b"\\')).toBe(replaced(SANDBOX, "'it\\'s'", "'a\\'b\"\\\\'"));
    expect(set('lua', 'a = "x"', 'a', '\u00011')).toBe('a = "\\0011"');
  });

  it('reads a returned table and tables in lists', () => {
    expect(valuesOf('lua', 'return {\n a = 1,\n list = { { b = "x" }, { b = "y" } },\n}\n')).toEqual({ a: '1', 'list/#1/b': 'x', 'list/#2/b': 'y' });
    expect(valuesOf('lua', 'local a = 1; b = { c = true }')).toEqual({ a: '1', 'b/c': 'true' });
    expect(parseConfig('lua', 'a = [[long\ntext]]\nb = 0xFF\n')).toEqual({ fields: [], textOnly: 2, problem: null });
  });

  it('gives no form for a program or a damaged file', () => {
    for (const text of ['function a() end', 'a = f(1)', 'a = 1 + 2', 'a = { 1, 2', 'print("x")', 'a = { b = c }', 'a = "x', 'a.b = 1', 'a = { b = 1 c = 2 }', '--[[ open', 'a == 1']) {
      expect(parseConfig('lua', text), text).toEqual({ fields: [], textOnly: 0, problem: null });
    }
  });
});

describe('checking a value', () => {
  const field = (values: Partial<ConfigField>): ConfigField => ({ id: 'a', section: [], key: 'a', description: '', kind: 'text', value: '', secret: false, ...values });

  it('names the problem', () => {
    const integer = field({ kind: 'integer', min: 1, max: 10 });
    expect(['1', '10', '0', '11', '1.5', '', 'x', '1 ', '0x5', '+5'].map((value) => checkValue(integer, value))).toEqual([null, null, 'range', 'range', 'integer', 'integer', 'integer', 'integer', 'integer', 'integer']);
    const decimal = field({ kind: 'decimal', max: 1 });
    expect(['0.5', '-3', '1e-5', '1.01', '1,5', 'NaN'].map((value) => checkValue(decimal, value))).toEqual([null, null, null, 'range', 'decimal', 'decimal']);
    const choice = field({ kind: 'choice', options: ['On', 'Off'] });
    expect(['On', 'off', 'maybe'].map((value) => checkValue(choice, value))).toEqual([null, null, 'choice']);
    expect(['true', 'false', 'yes'].map((value) => checkValue(field({ kind: 'boolean' }), value))).toEqual([null, null, 'choice']);
    expect(['', 'anything #', 'a\nb', 'a\rb'].map((value) => checkValue(field({}), value))).toEqual([null, null, 'line', 'line']);
  });
});

describe('lists of allowed values in comments', () => {
  const COMMENTS: [ModConfigFormat, (comment: string, value: string) => string][] = [
    ['ini', (comment, value) => `# ${comment}\na = ${value}\n`],
    ['toml', (comment, value) => `# ${comment}\na = "${value}"\n`],
    ['json', (comment, value) => `{\n  // ${comment}\n  "a": "${value}"\n}`],
    ['yaml', (comment, value) => `# ${comment}\na: '${value}'\n`],
    ['properties', (comment, value) => `# ${comment}\na=${value}\n`],
    ['forge', (comment, value) => `# ${comment}\nS:a=${value}\n`],
    ['lua', (comment, value) => `-- ${comment}\na = "${value}"\n`],
  ];

  it.each(COMMENTS)('are taken by %s only when every item is one word', (format, text) => {
    const read = (list: string, value: string): ConfigField => fieldOf(format, text(`Allowed values: ${list}`, value), 'a');
    expect(read('LOW, NORMAL, HIGH', 'LOW')).toMatchObject({ kind: 'choice', options: ['LOW', 'NORMAL', 'HIGH'], description: '' });
    expect(read('LOW, NORMAL, HIGH.', 'LOW')).toMatchObject({ kind: 'choice', options: ['LOW', 'NORMAL', 'HIGH'] });
    expect(read('minecraft:stone, minecraft:oak_log', 'minecraft:stone').kind).toBe('choice');
    const others: [string, string][] = [
      ['low, medium or high', 'low'],
      ['survival, creative (default)', 'survival'],
      ['[a, b, c]', 'b'],
      ['"a", "b"', 'a'],
      ['v1.19, v1.20.', 'v1.19'],
      ['low, high, etc.', 'low'],
      ['low, high, ...', 'low'],
      ['any', 'any'],
      ['x, 0-10', 'x'],
    ];
    for (const [list, value] of others) {
      const field = read(list, value);
      expect(field, list).toMatchObject({ kind: 'text', description: `Allowed values: ${list}` });
      expect(field.options, list).toBeUndefined();
    }
  });

  it('keep a number a number', () => {
    expect(fieldOf('yaml', '# Allowed values: 0, 1, 2 (recommended)\na: 1\n', 'a')).toMatchObject({ kind: 'integer', description: 'Allowed values: 0, 1, 2 (recommended)' });
    expect(fieldOf('yaml', '# Allowed values: 0, 1, 2.\na: 1\n', 'a')).toMatchObject({ kind: 'choice', options: ['0', '1', '2'] });
    // "auto" could not be written there
    for (const [format, text] of [['yaml', '# Allowed values: 1, 2, auto\na: 1\n'], ['toml', '# Allowed values: 1, 2, auto\na = 1\n'], ['toml', '# Allowed values: 1.5, 2\na = 1.5\n']] as [ModConfigFormat, string][]) {
      expect(fieldOf(format, text, 'a').options, text).toBeUndefined();
    }
  });

  it('may have several words per item where BepInEx writes them, but not in its descriptions', () => {
    const generated = '## How strong.\n# Setting type: String\n# Default value: Very Low\n# Acceptable values: Very Low, Quite High (new)\nA = Very Low\n';
    expect(fieldOf('ini', generated, 'A')).toMatchObject({ kind: 'choice', options: ['Very Low', 'Quite High (new)'], description: 'How strong.' });
    const described = '## Acceptable values: low, medium or high\n# Setting type: String\n# Default value: low\nA = low\n';
    expect(fieldOf('ini', described, 'A')).toMatchObject({ kind: 'text', description: 'Acceptable values: low, medium or high' });
  });
});

describe('a value that passes the check', () => {
  // [format, comment, what stands before and behind the value]
  const PLACES: [ModConfigFormat, string, string, string][] = [
    ['ini', '#', 'KEY = ', '\n'],
    ['toml', '#', 'KEY = ', '\n'],
    ['json', '//', '{ "KEY": ', '}'],
    ['yaml', '#', 'KEY: ', '\n'],
    ['properties', '#', 'KEY=', '\n'],
    ['forge', '#', 'I:KEY=', '\n'],
    ['forge', '#', 'D:KEY=', '\n'],
    ['forge', '#', 'KEY=', '\n'],
    ['lua', '--', 'KEY = ', '\n'],
  ];
  const HINTS = ['', 'Range: 0 ~ 100', 'Range: 0.0 ~ 100.0', 'Default: 0.5', 'Allowed values: 1, 2, 1.5', 'Allowed values: 1, 2, auto', 'Speed [range: 0.0 ~ 9.0, default: 1.0]', 'Speed. Min: 0.00 Max: 9.00 Default: 1.00', 'Setting type: Single', 'Setting type: Int32'];
  const VALUES = ['0', '1', '2', '-3', '-0', '1.5', '2.0', '0.25', '1e5', '1E5', '1e-5', '2.5e5', '2.5E+5', 'true', 'false', 'auto', 'x'];

  it.each(PLACES)('is written: %s with %s above %s', (format, sign, before, behind) => {
    let written = 0;
    for (const hint of HINTS) {
      for (const key of ['size', 'SpeedMultiplier']) {
        for (const old of ['1', '1.5', 'true']) {
          const text = `${sign} ${hint}\n${before.replace('KEY', key)}${old}${behind}`;
          const field = fieldOf(format, text, key);
          for (const value of VALUES.filter((candidate) => checkValue(field, candidate) === null)) {
            const changed = setField(format, text, field.id, value);
            if (changed === null) throw new Error(`${value} is refused: ${text}`);
            const after = fieldOf(format, changed, key);
            if (field.kind === 'integer' || field.kind === 'decimal') {
              expect(Number(after.value), text).toBe(Number(value));
              // the next change is as free as this one; a wrong value that is now one of the list becomes a choice
              expect([field.kind, 'choice'], text).toContain(after.kind);
            } else expect(after.value, text).toBe(value);
            written++;
          }
        }
      }
    }
    expect(written).toBeGreaterThan(100);
  });

  it('is written in the way that YAML 1.1 reads as a number', () => {
    expect(set('yaml', 'a: 1.5\n', 'a', '1e5')).toBe('a: 1.0e+5\n');
    expect(set('yaml', 'a: 1.5\n', 'a', '-2.5E-3')).toBe('a: -2.5E-3\n');
    expect(set('toml', 'a = 1.5\n', 'a', '1e5')).toBe('a = 1e5\n');
  });

  it('may be a fraction where the comment or the name of a whole number of Lua says so', () => {
    expect(set('lua', '-- Min: 0.00 Max: 4.00 Default: 1.00\na = 1\n', 'a', '1.5')).toBe('-- Min: 0.00 Max: 4.00 Default: 1.00\na = 1.5\n');
    expect(set('lua', 'LootMultiplier = 1', 'LootMultiplier', '1.5')).toBe('LootMultiplier = 1.5');
    expect(set('lua', 'Amount = 1', 'Amount', '1.5')).toBeNull();
  });
});

describe('secrets', () => {
  it('are told by the name of a text', () => {
    const secret = (key: string, value: string): boolean | undefined => parseConfig('ini', `${key}=${value}`).fields[0]?.secret;
    for (const key of ['Password', 'server_password', 'botToken', 'API Key', 'api-key', 'WebhookURL', 'clientSecret', 'dbPass', 'adminPwd']) expect(secret(key, 'x'), key).toBe(true);
    for (const key of ['Name', 'bypass', 'compass', 'Keyboard']) expect(secret(key, 'x'), key).toBe(false);
    expect(secret('password', '1234')).toBe(true);
    expect(secret('minPasswordLength', '8')).toBe(false);
    expect(secret('requirePassword', 'true')).toBe(false);
    expect(fieldOf('yaml', 'webhook:\n  url: https://x\n', 'webhook/url').secret).toBe(true);
  });
});

const FORMATS: ModConfigFormat[] = ['ini', 'toml', 'json', 'yaml', 'properties', 'forge', 'lua', 'text'];

describe('hostile and broken files', () => {
  it('has nothing for plain text', () => {
    expect(parseConfig('text', 'a=1')).toEqual({ fields: [], textOnly: 0, problem: null });
    expect(setField('text', 'a=1', 'a', '2')).toBeNull();
  });

  it('never throws, whatever the format', () => {
    const texts = ['', '\uFEFF', '\n', '\0', '\\', '"', "'", '{', '}', '[', ']', '=', ':', '#', '--[[', '/*', '<', '&a', '*a', '? a', '%YAML', ...SAMPLES.map(([, , text]) => text)];
    for (const format of FORMATS) {
      for (const text of texts) {
        // also a file that ends in the middle
        for (const part of [text, text.slice(0, text.length / 2), text.slice(text.length / 3)]) {
          const { fields, textOnly, problem } = parseConfig(format, part);
          if (problem !== null) {
            expect(problem.line).toBeGreaterThanOrEqual(1);
            expect(problem.line).toBeLessThanOrEqual(part.split('\n').length);
            expect([fields, textOnly]).toEqual([[], 0]);
          }
          for (const field of fields.slice(0, 5)) setField(format, part, field.id, 'x');
        }
      }
    }
  });

  it('takes names like __proto__ for names', () => {
    const texts: [ModConfigFormat, string][] = [
      ['ini', '[__proto__]\nconstructor=1\n'],
      ['toml', '[__proto__]\nconstructor = 1\n'],
      ['json', '{"__proto__": {"constructor": 1}}'],
      ['yaml', '__proto__:\n  constructor: 1\n'],
      ['forge', '__proto__ {\nI:constructor=1\n}\n'],
      ['lua', '__proto__ = { constructor = 1 }'],
    ];
    for (const [format, text] of texts) {
      const [field, ...others] = parseConfig(format, text).fields;
      expect(field, format).toMatchObject({ section: ['__proto__'], key: 'constructor', value: '1' });
      expect(others).toEqual([]);
      expect(setField(format, text, field?.id ?? '', '2')).toBe(text.replace('1', '2'));
    }
    expect(valuesOf('properties', '__proto__=1')).toEqual(Object.fromEntries([['__proto__', '1']]));
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
  });

  // Far above what it takes, and far below the minutes of a reader that goes back again and again
  const LIMIT = 6000;
  const quick = (format: ModConfigFormat, text: string): ConfigField[] => {
    const from = performance.now();
    const { fields } = parseConfig(format, text);
    const field = fields.at(-1);
    if (field !== undefined) expect(setField(format, text, field.id, '7')).not.toBeNull();
    expect(performance.now() - from, `${format} ${text.slice(0, 20)}`).toBeLessThan(LIMIT);
    return fields;
  };
  const numbers = (count: number): number[] => Array.from({ length: count }, (_, index) => index);
  const words = 'A description of what this setting does and when to change it. '.repeat(3);

  it.each<[ModConfigFormat, (index: number) => string]>([
    ['ini', (index) => `[Section ${index}]\n## ${words}\n# Setting type: Int32\n# Default value: 5\nKey = 5\n\n`],
    ['toml', (index) => `[section${index}]\n\t#${words}\n\t#Range: 0 ~ 10\n\tkey = 5\n`],
    ['yaml', (index) => `section-${index}:\n  # ${words}\n  key: 5\n`],
    ['properties', (index) => `# ${words}\nkey.${index}=5\n`],
    ['forge', (index) => `section${index} {\n    # ${words} [range: 0 ~ 10, default: 5]\n    I:key=5\n}\n`],
    ['json', (index) => `${index === 0 ? '{' : ','}\n  // ${words}\n  "key${index}": 5`],
    ['lua', (index) => `Section${index} = {\n    -- ${words} Min: 1 Max: 10 Default: 5\n    Key = 5,\n}\n`],
  ])('reads and changes 1 MB of %s quickly', (format, part) => {
    const text = `${numbers(4000).map(part).join('')}${format === 'json' ? '\n}' : ''}`;
    expect(text.length).toBeGreaterThan(800_000);
    expect(quick(format, text)).toHaveLength(4000);
  });

  it('reads YAML only up to a size that stays quick', () => {
    const lines = (count: number): string => numbers(count).map((index) => `some-key-${index}: 5\n`).join('');
    expect(quick('yaml', lines(9_900))).toHaveLength(9_900);
    expect(parseConfig('yaml', lines(10_100))).toEqual({ fields: [], textOnly: 1, problem: null });
  });

  it('leaves files with masses of values to the text view', () => {
    const texts: [ModConfigFormat, string][] = [
      ['ini', 'a=1\n'.repeat(250_000)],
      ['json', `[${'{"a":1},'.repeat(100_000)}]`],
      ['yaml', 'a: 1\n'.repeat(200_000)],
      ['yaml', `a: [${'1,'.repeat(400_000)}]`],
      ['yaml', '"'.repeat(1_000_000)],
      ['yaml', '\n'.repeat(1_000_000)],
    ];
    for (const [format, text] of texts) {
      expect(quick(format, text)).toEqual([]);
      expect(parseConfig(format, text)).toMatchObject({ problem: null });
      expect(parseConfig(format, text).textOnly).toBeGreaterThan(0);
    }
  });

  it('is not slowed down or broken by deep nesting and endless lines', () => {
    const parts = ['[', '{', '{"a":', '[{"a":', 'a = {', '- ', 'a {\n', 'a.', '[[a.', ' ', '\t', '#', '# ', '"', '\\', '-', '=', '<', '1', '_', '1_', '/*', '--', '\n', '# a\n', 'a', "''", '"""', 'Min: 1 ', '{a: ', '? '];
    for (const format of FORMATS) {
      for (const part of parts) {
        const text = part.repeat(200_000 / part.length);
        quick(format, text);
        quick(format, `a = ${text}\nb = 1`);
      }
    }
  }, 120_000);

  it('keeps values that are nested too deep for the text view', () => {
    const text = `${'{"a":'.repeat(100)}1${'}'.repeat(100)}`;
    expect(parseConfig('json', text)).toEqual({ fields: [], textOnly: 1, problem: null });
  });
});
