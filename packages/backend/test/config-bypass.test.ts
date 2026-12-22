import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Server } from '../src/db/schema.js';
import { PalworldAdapter, setOptions } from '../src/games/palworld/adapter.js';
import { setProperties, SevenDaysAdapter } from '../src/games/sevendays/adapter.js';
import { TerrariaAdapter, writeConfig } from '../src/games/terraria/adapter.js';
import { ZomboidAdapter } from '../src/games/zomboid/adapter.js';
import { readIniValues, setIniValues } from '../src/games/zomboid/ini.js';
import type { SteamCmd } from '../src/steam/steamcmd.js';

// WorldFoundry writes some values into the settings files at every start. Nothing an operator can put into these files
// may bring another value to the game, in whatever way it reads them.

const refused = expect.objectContaining({ code: 'CONFIG_FILE_INVALID' });
// the editor accepts files up to 1 MiB
const HUGE = 1024 * 1024;
function fast<T>(run: () => T): T {
  const started = performance.now();
  try {
    return run();
  } finally {
    expect(performance.now() - started).toBeLessThan(3000);
  }
}

describe.each([
  ['Terraria', (text: string) => writeConfig(text, { port: '7777', password: 'x' }), 'port', 'password'],
  ['Project Zomboid', (text: string) => setIniValues(text, { DefaultPort: '7777', UDPPort: 'x' }), 'DefaultPort', 'UDPPort'],
])('%s: Key=Value lines', (_game, write, port, other) => {
  it.each([
    ['a repeated key', (key: string) => `${key}=1\n${key}=2\n`],
    ['another letter case', (key: string) => `${key.toUpperCase()}=1\n`],
    ['a second one in another letter case', (key: string) => `${key}=1\n${key.toUpperCase()}=2\n`],
    ['spaces around the key', (key: string) => `  ${key}\t = 1\n${key}=2\n`],
    ['a byte order mark', (key: string) => `\ufeff${key}=1\n`],
    ['control and invisible characters', (key: string) => `\u0001${key}=1\n${key}\u200b=2\n`],
    ['a lone carriage return', (key: string) => `#x\r${key}=1\n`],
  ])('leaves one value: %s', (_form, text) => {
    const next = write(`motd=Hi\n${text(port)}`);
    const lines = next.split(/\r\n|\r|\n/);
    expect(lines.filter((line) => line.replace(/[^a-z=]/gi, '').toLowerCase().startsWith(`${port.toLowerCase()}=`))).toEqual([`${port}=7777`]);
    expect(lines).toContain('motd=Hi');
    expect(lines).toContain(`${other}=x`);
    expect(write(next)).toBe(next);
  });

  it('writes a key on the first line without the byte order mark', () => {
    expect(write(`\ufeff${port}=1\n`)).toBe(`${port}=7777\n${other}=x\n`);
  });

  it('keeps comments, order, unknown keys and line ends', () => {
    const text = `# ${port}=5 is the port\r\n\r\n Motd = a = b \r\nnonsense\r\n${port}=1\r\n#${port}=3\r\nmy${port}=4\r\n\r\n`;
    const next = write(text);
    expect(next).toBe(`${text.replace(`\r\n${port}=1`, `\r\n${port}=7777`)}${other}=x\r\n`);
    expect(write(next)).toBe(next);
  });

  it('is fast for hostile text', () => {
    for (const text of [' '.repeat(HUGE), `${' '.repeat(HUGE)}${port}=1`, '='.repeat(HUGE), `${port}=1\n`.repeat(HUGE / 16), '\n'.repeat(HUGE), '#'.repeat(HUGE)]) {
      expect(fast(() => write(text)).split('\n').filter((line) => line === `${port}=7777`)).toHaveLength(1);
    }
  });
});

describe('Project Zomboid: reading', () => {
  it('finds what the writer would replace', () => {
    expect(readIniValues('\ufeffdefaultport = 5\n').get('DefaultPort')?.trim()).toBe('5');
    expect(readIniValues('DefaultPort=1\nDefaultPort=2\n').get('DefaultPort')).toBe('2');
    expect(readIniValues('DefaultPort=1\nDEFAULTPORT=2\n').get('DefaultPort')).toBe('1');
    expect(readIniValues('#x\rresetid=2\n').has('ResetID')).toBe(true);
    expect(readIniValues('#ResetID=2\n').has('ResetID')).toBe(false);
  });
});

describe('7 Days to Die: serverconfig.xml', () => {
  const write = (xml: string): string => setProperties(xml, { ServerPort: '26900', TelnetEnabled: 'true' });
  const file = (body: string): string => `<?xml version="1.0"?>\n<ServerSettings>\n${body}\n\t<property name="TelnetEnabled" value="true"/>\n</ServerSettings>\n`;
  const GOOD = '<property name="ServerPort" value="26900"/>';

  it.each([
    ['repeated', '\t<property name="ServerPort" value="1"/>\n\t<property name="ServerPort" value="2"/>'],
    ['other order', '\t<property value="1" name="ServerPort"/>'],
    ['single quotes', "\t<property name='ServerPort' value='1'/>"],
    ['spaces around "="', '\t<property name = "ServerPort" value = "1" />'],
    ['more attributes', '\t<property x="1" name="ServerPort" value="1" y="a > b"/>'],
    ['line breaks', '\t<property\n\tname="ServerPort"\r\n\tvalue="1"\n/>'],
    ['an end tag', '\t<property name="ServerPort" value="1"></property>'],
    ['content', '\t<property name="ServerPort" value="1"><property name="ServerPort" value="2"/></property>'],
    ['nested', '\t<property name="ServerPort" value="1"/>\n\t<property name="Mine" value="1"><property name="ServerPort" value="2"/></property>'],
    ['another letter case', '\t<property name="serverport" value="1"/>\n\t<Property Name="ServerPort" value="2"/>'],
    ['entities', '\t<property name="Server&#80;or&#x74;" value="1"/>'],
    ['spaces in the name', '\t<property name=" ServerPort " value="1"/>'],
    ['another tag', '\t<setting name="ServerPort" value="1"/>'],
    ['no value', '\t<property name="ServerPort"/>'],
    ['another attribute for the value', '\t<property name="ServerPort" xvalue="1"/>'],
    ['a prefix', '\t<property a:name="ServerPort" value="1"/>'],
  ])('leaves one value: %s', (_form, body) => {
    const next = write(file(body));
    const live = next.replace(/<!--[^]*?-->/g, '');
    expect(live.match(/ServerPort/gi)).toHaveLength(1);
    expect(live).toContain(GOOD);
    expect(live).not.toContain('&#');
    expect(write(next)).toBe(next);
  });

  it('does not take a comment for the setting', () => {
    const comment = '\t<!-- <property name="ServerPort" value="1"/> -->';
    expect(write(file(comment))).toBe(file(comment).replace('</ServerSettings>', `\t${GOOD}\n</ServerSettings>`));
    expect(write(file(`${comment}\n\t<property name="ServerPort" value="2"/>`))).toBe(file(`${comment}\n\t${GOOD}`));
  });

  it('keeps comments, order, unknown settings, the spaces of the usual form and line ends', () => {
    const text = [
      '\ufeff<?xml version="1.0" encoding="UTF-8"?>',
      '<!-- top -->',
      '<ServerSettings>',
      '\t<!-- a > b & "c" -->',
      '\t<property name="DayNightLength"\t\tvalue=\'60\' />  <!-- minutes -->',
      '',
      '\t<property name="ServerPort"\t\t\t\tvalue="1"/>\t<!-- port -->',
      '\t<property name="TelnetEnabled" value="false"/>',
      '\t<property name="Mod.Rule" value="&lt;x&gt;"/>',
      '</ServerSettings>',
      '',
    ].join('\r\n');
    expect(write(text)).toBe(text.replace('value="1"/>', 'value="26900"/>').replace('value="false"', 'value="true"'));
  });

  it('adds missing settings, also to an empty root', () => {
    expect(write('<ServerSettings/>')).toBe(`<ServerSettings>\n\t${GOOD}\n\t<property name="TelnetEnabled" value="true"/>\n</ServerSettings>`);
    // the end tag in a comment is not the end
    expect(write('<ServerSettings>\n<!-- </ServerSettings> -->\n</ServerSettings>\n')).toBe(
      `<ServerSettings>\n<!-- </ServerSettings> -->\n\t${GOOD}\n\t<property name="TelnetEnabled" value="true"/>\n</ServerSettings>\n`,
    );
  });

  it.each([
    ['no end tag', '<ServerSettings>\n<property name="ServerPort" value="1"/>\n'],
    ['a second end tag', '<ServerSettings>\n</ServerSettings>\n</ServerSettings>\n'],
    ['a second root', '<ServerSettings/><ServerSettings/>'],
    ['another root', '<Settings></Settings>'],
    ['no element', 'hello'],
    ['an open comment', '<ServerSettings><!-- </ServerSettings>'],
    ['an open tag', '<ServerSettings><property name="ServerPort" value="1"</ServerSettings>'],
    ['an open value', '<ServerSettings><property name="ServerPort value=1/></ServerSettings>'],
    ['no quotes', '<ServerSettings><property name=ServerPort value=1/></ServerSettings>'],
    ['a document type with entities', '<!DOCTYPE x [<!ENTITY p "ServerPort">]><ServerSettings><property name="&p;" value="1"/></ServerSettings>'],
    ['an entity in a name', '<ServerSettings><property name="&p;" value="1"/></ServerSettings>'],
    ['two names', '<ServerSettings><property Name="Foo" name="ServerPort" value="1"/></ServerSettings>'],
    ['two names with a prefix', '<ServerSettings><property a:name="Foo" name="ServerPort" value="1"/></ServerSettings>'],
    ['two values', '<ServerSettings><property name="ServerPort" Value="26900" value="1"/></ServerSettings>'],
    ['a number as name', '<ServerSettings><property name="17" value="1"/></ServerSettings>'],
    ['a list as name', '<ServerSettings><property name="ServerPort,ServerPort" value="1"/></ServerSettings>'],
    ['an encoding that hides tags', '<?xml version="1.0" encoding="utf-7"?><ServerSettings>+ADw-property name=+ACI-ServerPort+ACI- value=+ACI-1+ACI-/+AD4-</ServerSettings>'],
  ])('refuses a broken file: %s', (_form, text) => {
    expect(() => write(text)).toThrowError(refused);
  });

  it('names the line', () => {
    expect(() => write('<ServerSettings>\n\n<property name="A" value="1">\n</ServerSettings>\n')).toThrowError(/line 4/);
  });

  it('is fast for hostile text', () => {
    const attempt = (text: string): void =>
      fast(() => {
        try {
          write(text);
        } catch (error) {
          expect(error).toEqual(refused);
        }
      });
    attempt(`<ServerSettings>${'<property name="ServerPort" value="1"/>'.repeat(HUGE / 40)}</ServerSettings>`);
    attempt(`<ServerSettings>${'<a>'.repeat(HUGE / 3)}`);
    attempt(`<ServerSettings><property name="ServerPort"${' '.repeat(HUGE)}value`);
    attempt(`<ServerSettings><property ${'a="1" '.repeat(HUGE / 6)}/></ServerSettings>`);
    attempt(`<ServerSettings>${'<!--'.repeat(HUGE / 4)}`);
    attempt('<'.repeat(HUGE));
    attempt(' '.repeat(HUGE));
    attempt(`<?xml ${'encoding '.repeat(HUGE / 9)}?><ServerSettings/>`);
  });
});

describe('Palworld: OptionSettings', () => {
  const HEAD = '[/Script/Pal.PalGameWorldSettings]';
  const write = (ini: string): string => setOptions(ini, { AdminPassword: 'secret', ServerPlayerMaxNum: 16 });
  const DONE = `${HEAD}\nOptionSettings=(AdminPassword="secret",ServerPlayerMaxNum=16)\n`;

  it.each([
    ['repeated', '(AdminPassword="a",ServerPlayerMaxNum=1,ServerPlayerMaxNum=2,AdminPassword="b")'],
    ['another letter case', '(adminpassword="a",SERVERPLAYERMAXNUM=1)'],
    ['spaces', '( AdminPassword = "a" , ServerPlayerMaxNum =1 ) '],
    ['an index', '(AdminPassword[0]="a",ServerPlayerMaxNum(0)=1)'],
    ['empty entries', '(AdminPassword="a",,ServerPlayerMaxNum=1,)'],
    ['a comma and a bracket in the value', '(AdminPassword="a,)b",ServerPlayerMaxNum=1)'],
    ['nothing', ''],
  ])('leaves one value: %s', (_form, options) => {
    expect(write(`${HEAD}\nOptionSettings=${options}\n`)).toBe(DONE);
    expect(write(DONE)).toBe(DONE);
  });

  it.each([
    ['a second line', `${HEAD}\nOptionSettings=(ServerPlayerMaxNum=1)\nOptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['other forms of the line', `${HEAD}\noptionsettings = (ServerPlayerMaxNum=1)\n+OptionSettings=(ServerPlayerMaxNum=99)\nOptionSettings[0]=(ServerPlayerMaxNum=9)\n`],
    ['a second section', `${HEAD}\nOptionSettings=(ServerPlayerMaxNum=1)\n${HEAD}\nOptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['a second section with another spelling', `${HEAD}\nOptionSettings=(ServerPlayerMaxNum=1)\n [/script/pal.palgameworldsettings ] \nOptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['a line without section', `OptionSettings=(ServerPlayerMaxNum=1)\n`],
    ['only a line without a line end', 'OptionSettings=(ServerPlayerMaxNum=1)'],
    ['a lone carriage return', `${HEAD}\nOptionSettings=(ServerPlayerMaxNum=1)\rOptionSettings=(ServerPlayerMaxNum=99)\n`],
  ])('leaves one line in one section: %s', (_form, ini) => {
    const next = write(ini);
    expect(next.replace(/\r/g, '\n')).toBe(DONE.replace('AdminPassword="secret",ServerPlayerMaxNum=16', 'ServerPlayerMaxNum=16,AdminPassword="secret"'));
    expect(write(next)).toBe(next);
  });

  it('puts the line into the section of the game, not another one', () => {
    const next = write(`${HEAD}\n[Other]\nOptionSettings=(ExpRate=2,ServerPlayerMaxNum=1)\nKey=1\n`);
    expect(next).toBe(`${HEAD}\nOptionSettings=(ExpRate=2,ServerPlayerMaxNum=16,AdminPassword="secret")\n[Other]\nKey=1\n`);
    expect(write(next)).toBe(next);
  });

  it.each([
    ['a backslash in a comment', `; x \\\n${HEAD}\nOptionSettings=(ExpRate=2)\n`],
    ['an open curly bracket', `[Other]\nKey={\n${HEAD}\nOptionSettings=(ExpRate=2)\n`],
    ['a curly bracket in a comment', `; {\n${HEAD}\nOptionSettings=(ExpRate=2)\n`],
    ['a file without the section', 'Key={'],
    ['a split key', `${HEAD}\nOptionSettings=(ExpRate=2)\nOption\\\nSettings=(ServerPlayerMaxNum=99)\n`],
    ['a split line', `${HEAD}\nOptionSettings=(ExpRate=2)\nOptionSettings\\\n=(ServerPlayerMaxNum=99)\n`],
    ['a split header', `${HEAD}\nOptionSettings=(ExpRate=2)\n[/Script/Pal.\\\nPalGameWorldSettings]\nOptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['a second line behind "|"', `${HEAD}\nOptionSettings=(ExpRate=2)\nX=1|OptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['a second line behind "|" in a comment', `${HEAD}\nOptionSettings=(ExpRate=2)\n; x |OptionSettings=(ServerPlayerMaxNum=99)\n`],
    ['a header behind "|"', `${HEAD}\nX=1|[Other]\nOptionSettings=(ExpRate=2)\n`],
    ['"|" behind an open quotation mark', `${HEAD}\nX="1\nY=1|[Other]\nOptionSettings=(ExpRate=2)\n`],
  ])('refuses lines that Unreal joins or splits: %s', (_form, ini) => {
    expect(() => write(ini)).toThrowError(refused);
    expect(() => write(ini)).toThrowError(/line \d+/);
  });

  it.each(['1//', 'a|b', '{', '}', 'a\\', 'https://example.com', '(A,b//c)', '(A|B)'])('refuses %s without quotation marks', (value) => {
    expect(() => write(`${HEAD}\nOptionSettings=(A=${value},ServerPlayerMaxNum=1)\n`)).toThrowError(/needs quotation marks/);
    expect(write(`${HEAD}\nOptionSettings=(A="https://a.example/|{}",ServerPlayerMaxNum=1)\n`)).toContain('(A="https://a.example/|{}",ServerPlayerMaxNum=16,');
  });

  it('says that the settings must stand in one line', () => {
    for (const end of ['', ' \\']) expect(() => write(`${HEAD}\nOptionSettings=(ExpRate=2,${end}\nServerPlayerMaxNum=1)\n`)).toThrowError(/in one line/);
  });

  it('keeps the other keys of a repeated section in the section of the game', () => {
    const next = write(`${HEAD}\nOptionSettings=()\nA=1\n[Other]\nB=2\n${HEAD}\nC=3\n[Last]\nD=4`);
    expect(next).toBe(`${DONE}A=1\nC=3\n[Other]\nB=2\n[Last]\nD=4`);
    expect(write(next)).toBe(next);
  });

  it('accepts the file of the game', () => {
    const shipped = [
      '; This configuration file is a sample of the default server settings.',
      '; Changes to this file will NOT be reflected on the server.',
      '; To change the server settings, modify Pal/Saved/Config/WindowsServer/PalWorldSettings.ini.',
      HEAD,
      'OptionSettings=(Difficulty=None,RandomizerType=None,RandomizerSeed="",bIsRandomizerPalLevelRandom=False,DayTimeSpeedRate=1.000000,ExpRate=1.000000,DeathPenalty=All,bEnablePlayerToPlayerDamage=False,DropItemMaxNum=3000,GuildPlayerMaxNum=20,PalEggDefaultHatchingTime=72.000000,WorkSpeedRate=1.000000,AutoSaveSpan=30.000000,bIsPvP=False,CoopPlayerMaxNum=4,ServerPlayerMaxNum=32,ServerName="Default Palworld Server",ServerDescription="",AdminPassword="",ServerPassword="",PublicPort=8211,PublicIP="",RCONEnabled=False,RCONPort=25575,Region="",bUseAuth=True,BanListURL="https://b.palworldgame.com/api/banlist.txt",RESTAPIEnabled=False,RESTAPIPort=8212,bShowPlayerList=False,ChatPostLimitPerMinute=30,CrossplayPlatforms=(Steam,Xbox,PS5,Mac),bIsUseBackupSaveData=True,LogFormatType=Text,SupplyDropSpan=180,DenyTechnologyList=,GuildRejoinCooldownMinutes=0,BlockRespawnTime=5.000000)',
      '',
    ].join('\r\n');
    expect(write(shipped)).toBe(shipped.replace('ServerPlayerMaxNum=32', 'ServerPlayerMaxNum=16').replace('AdminPassword=""', 'AdminPassword="secret"'));
  });

  it('keeps comments, order, unknown keys and line ends', () => {
    const ini = `; my server\r\n\r\n${HEAD}\r\n;OptionSettings=(old)\r\nOptionSettings=(Difficulty=None,ServerPlayerMaxNum=32,CrossplayPlatforms=(Steam,Xbox,"A,B"),Deny=,Text="a (b), c=d \\n",AdminPassword="")\r\n\r\n[Other]\r\n Key = 1 \r\n`;
    const next = write(ini);
    expect(next).toBe(ini.replace('MaxNum=32', 'MaxNum=16').replace('AdminPassword=""', 'AdminPassword="secret"'));
    expect(write(next)).toBe(next);
  });

  it.each([
    ['a quotation mark in a text', '(Text="a\\",ServerPlayerMaxNum=99,X=",Y=1)'],
    ['an open text', '(Text="a,ServerPlayerMaxNum=99)'],
    ['a quotation mark in a value', '(Text=a"b,ServerPlayerMaxNum=99,X=c"d)'],
    ['a value in a list', '(List=(Steam,ServerPlayerMaxNum=99))'],
    ['an open list', '(List=(Steam,Xbox)'],
    ['no brackets', 'ServerPlayerMaxNum=99'],
    ['no closing bracket', '(ServerPlayerMaxNum=99'],
    ['text behind the bracket', '(ServerPlayerMaxNum=1),ServerPlayerMaxNum=99)'],
    ['a key in quotation marks', '("ServerPlayerMaxNum"=99)'],
    ['a key with other characters', '(Server PlayerMaxNum=99)'],
    ['no value', '(ExpRate,ServerPlayerMaxNum=99)'],
  ])('refuses what can be read in two ways: %s', (_form, options) => {
    expect(() => write(`${HEAD}\nOptionSettings=${options}\n`)).toThrowError(refused);
  });

  it('is fast for hostile text', () => {
    const attempt = (options: string): void =>
      fast(() => {
        try {
          write(`${HEAD}\nOptionSettings=${options}`);
        } catch (error) {
          expect(error).toEqual(refused);
        }
      });
    for (const part of ['(', '"', ',', ' ', '\\"', 'A=1,', 'A', '(A=(', '[', 'ServerPlayerMaxNum=1,']) {
      attempt(part.repeat(HUGE / part.length));
      attempt(`(${part.repeat(HUGE / part.length)}`);
    }
    fast(() => write(`${HEAD}\n`.repeat(HUGE / 40)));
    fast(() => write('OptionSettings=\n'.repeat(HUGE / 16)));
  });
});

describe('the encoding of the file at the start', () => {
  const steam = {} as SteamCmd;
  const HEAD = '[/Script/Pal.PalGameWorldSettings]';
  const utf16le = (text: string): Buffer => Buffer.from(`\ufeff${text}`, 'utf16le');
  const utf16be = (text: string): Buffer => utf16le(text).swap16();
  const server = (settings: object): Server => ({ id: 's', name: 'Müller', port: 7777, minRamMb: 1024, maxRamMb: 2048, gameSettings: JSON.stringify(settings) }) as Server;
  const pal = server({ maxPlayers: 16, password: '', adminPassword: 'secret123', public: false, queryPort: 27015, restPort: 8212 });
  const PAL_VALUES = 'ServerName="Müller",ServerPassword="",AdminPassword="secret123",ServerPlayerMaxNum=16,PublicPort=7777,RESTAPIEnabled=True,RESTAPIPort=8212,RCONEnabled=False';
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'wf-encoding-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));
  const put = async (rel: string, content: string | Buffer): Promise<string> => {
    const file = path.join(dir, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, { mode: 0o755 });
    return file;
  };
  const palworld = new PalworldAdapter({ steam, platform: 'linux' });
  const PAL_INI = 'server/Pal/Saved/Config/LinuxServer/PalWorldSettings.ini';

  it.each([
    ['UTF-16LE', utf16le],
    ['UTF-16BE', utf16be],
    ['UTF-8 with a byte order mark', (text: string) => Buffer.from(`\ufeff${text}`)],
    ['UTF-8', (text: string) => Buffer.from(text)],
  ])('Palworld keeps %s', async (_name, encode) => {
    await put('server/PalServer.sh', '');
    const file = await put(PAL_INI, encode(`; für uns\r\n${HEAD}\r\nOptionSettings=(ServerDescription="Grüße",ServerPlayerMaxNum=99)\r\n`));
    await palworld.planStart(pal, dir);
    const done = `; für uns\r\n${HEAD}\r\nOptionSettings=(ServerDescription="Grüße",ServerPlayerMaxNum=16,${PAL_VALUES.replace('ServerPlayerMaxNum=16,', '')})\r\n`;
    expect(await readFile(file)).toEqual(encode(done));
    await palworld.afterClone(pal, dir);
    expect(await readFile(file)).toEqual(encode(done));
  });

  it('Palworld adds the line to a UTF-16 file without one, and takes a UTF-16 template', async () => {
    await put('server/PalServer.sh', '');
    const file = await put(PAL_INI, utf16le('; für uns\n'));
    await palworld.planStart(pal, dir);
    expect(await readFile(file)).toEqual(utf16le(`; für uns\n${HEAD}\nOptionSettings=(${PAL_VALUES})\n`));
    await rm(file);
    await put('server/DefaultPalWorldSettings.ini', utf16le(`${HEAD}\nOptionSettings=(ServerDescription="Grüße")\n`));
    await palworld.planStart(pal, dir);
    expect(await readFile(file)).toEqual(utf16le(`${HEAD}\nOptionSettings=(ServerDescription="Grüße",${PAL_VALUES})\n`));
  });

  it('Palworld keeps UTF-16 when the world of the server changes', async () => {
    const file = await put('server/Pal/Saved/Config/LinuxServer/GameUserSettings.ini', utf16le('[A]\nName=Grüße\nDedicatedServerName=OLD\n'));
    await palworld.afterClone(pal, dir);
    expect((await readFile(file)).subarray(2).toString('utf16le')).toMatch(/^\[A\]\nName=Grüße\nDedicatedServerName=[0-9A-F]{32}\n$/);
    await mkdir(path.join(dir, 'server/Pal/Saved/SaveGames/0/NEW'), { recursive: true });
    await palworld.worldImport.after?.({ dir } as Parameters<NonNullable<typeof palworld.worldImport.after>>[0]);
    expect(await readFile(file)).toEqual(utf16le('[A]\nName=Grüße\nDedicatedServerName=NEW\n'));
  });

  const strictUtf8 = async (file: string): Promise<string> => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
  const latin1 = (text: string): Buffer => Buffer.from(text, 'latin1');
  const sevenDays = async (): Promise<void> => {
    await put('server/7DaysToDieServer.x86_64', '');
    const row = server({ world: 'Navezgane', gameName: 'A', seed: 'B', worldSize: 6144, maxPlayers: 8, password: 'geheimü', telnetPort: 8081, telnetPassword: 'secret123', extraPorts: [7778, 7779] });
    await new SevenDaysAdapter({ steam, platform: 'linux' }).planStart(row, dir);
  };

  it.each([
    ['no', 'UTF-8', (text: string) => Buffer.from(text), ''],
    ['no', 'Latin-1', latin1, ''],
    ['utf-8', 'Latin-1', latin1, 'utf-8'],
    ['UTF-8', 'UTF-8 with a byte order mark', (text: string) => Buffer.from(`\ufeff${text}`), 'UTF-8'],
    ['us-ascii', 'UTF-8', (text: string) => Buffer.from(text), 'utf-8'],
    ['ISO-8859-1', 'Latin-1', latin1, 'utf-8'],
    ['windows-1252', 'Latin-1', latin1, 'utf-8'],
    ['utf-16', 'UTF-16LE', utf16le, 'utf-8'],
    ['utf-16', 'UTF-16BE', utf16be, 'utf-8'],
    ['utf-16le', 'UTF-16LE', utf16le, 'utf-8'],
    ['UTF-16BE', 'UTF-16BE', utf16be, 'utf-8'],
  ])('7 Days to Die: %s encoding declared in %s becomes UTF-8', async (declared, _name, encode, after) => {
    const xml = (name: string, port: number): string =>
      `<?xml version="1.0"${name === '' ? '' : ` encoding="${name}"`}?>\n<ServerSettings>\n\t<!-- Grüße -->\n\t<property name="ServerPort" value="${port}"/>\n`;
    const file = await put('data/serverconfig.xml', encode(`${xml(declared === 'no' ? '' : declared, 1)}</ServerSettings>\n`));
    await sevenDays();
    const text = await strictUtf8(file);
    expect(text.startsWith(xml(after, 7777))).toBe(true);
    expect(text).toContain('<property name="ServerName" value="Müller"/>');
    expect(text).toContain('<property name="ServerPassword" value="geheimü"/>');
  });

  it('7 Days to Die: another declared encoding is refused and the file left alone', async () => {
    const content = '<?xml version="1.0" encoding="utf-7"?>\n<ServerSettings>\n</ServerSettings>\n';
    const file = await put('data/serverconfig.xml', content);
    await expect(sevenDays()).rejects.toMatchObject({ code: 'CONFIG_FILE_INVALID' });
    expect(await readFile(file, 'utf8')).toBe(content);
  });

  it.each([
    ['', ''],
    ['with a UTF-8 mark ', '\ufeff'],
  ])('Latin-1 %sis read, and UTF-8 written', async (_name, mark) => {
    const old = (text: string): Buffer => Buffer.concat([Buffer.from(mark), latin1(text)]);
    await put('server/PalServer.sh', '');
    const ini = await put(PAL_INI, old(`${HEAD}\nOptionSettings=(ServerDescription="Grüße")\n`));
    await palworld.planStart({ ...pal, gameSettings: pal.gameSettings.replace('"password":""', '"password":"geheimü"') }, dir);
    expect(await strictUtf8(ini)).toBe(`${mark}${HEAD}\nOptionSettings=(ServerDescription="Grüße",${PAL_VALUES.replace('ServerPassword=""', 'ServerPassword="geheimü"')})\n`);

    const config = await put('serverconfig.txt', old('motd=Grüße\npassword=alt\n'));
    await terraria('geheimü');
    expect(await strictUtf8(config)).toMatch(/^motd=Grüße\npassword=geheimü\n/);

    const zomboidIni = await put('data/Server/p.ini', old('PublicName=Müller\nPassword=geheimü\n'));
    await zomboid();
    expect(await strictUtf8(zomboidIni)).toBe('PublicName=Müller\nPassword=geheimü\nDefaultPort=7777\nUDPPort=7778\n');
  });

  const terraria = async (password = ''): Promise<string> => {
    await put('server/TerrariaServer.bin.x86_64', '');
    await new TerrariaAdapter({ tmpDir: dir, platform: 'linux' }).planStart(server({ world: 'World', size: 1, difficulty: 0, maxPlayers: 8, password, version: '' }), dir);
    return 'serverconfig.txt';
  };
  const zomboid = async (): Promise<string> => {
    await put('server/start-server.sh', '');
    await put('server/ProjectZomboid64.json', '{"vmArgs":[]}');
    await new ZomboidAdapter({ steam, platform: 'linux' }).planStart(server({ profile: 'p', branch: 'public', udpPort: 7778, adminPassword: 'secret123' }), dir);
    return 'data/Server/p.ini';
  };
  it.each([
    ['Terraria', () => terraria(), 'serverconfig.txt', 'port', 'motd'],
    ['Project Zomboid', zomboid, 'data/Server/p.ini', 'DefaultPort', 'PublicDescription'],
  ])('%s keeps the text of the user', async (_game, start, rel, port, other) => {
    const text = `${port}=1\n${other}=Grüße\n`;
    for (const content of [text, `\ufeff${text}`, `\ufeff${text.replace('=1', '=7777')}`, utf16le(text), utf16be(text)]) {
      const file = await put(rel, content);
      await start();
      expect(await readFile(file, 'utf8')).toMatch(new RegExp(`^${port}=7777\n${other}=Grüße\n`));
    }
    // UTF-16 without its mark and UTF-32 are not guessed, and not touched
    const utf32be = Buffer.concat([...`\ufeff${text}`].map((char) => Buffer.from([0, 0, 0, char.charCodeAt(0)])));
    utf32be.set([0, 0, 0xfe, 0xff]);
    for (const content of [Buffer.from(text, 'utf16le'), Buffer.from(text, 'utf16le').swap16(), Buffer.from('port=1\n', 'utf16le'), utf32be]) {
      const file = await put(rel, content);
      await expect(start()).rejects.toMatchObject({ code: 'CONFIG_FILE_INVALID' });
      expect(await readFile(file)).toEqual(content);
    }
  });
});
