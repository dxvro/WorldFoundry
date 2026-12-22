import { afterEach, describe, expect, it } from 'vitest';
import type { ActivityPage, DiscordBotView, DiscordPerson, DiscordTestResult } from '../src/contract.js';
import { appSettings, type NewServer, type Server } from '../src/db/schema.js';
import { InteractionHandler, labels, LIMITS, REFUSAL, UserLimiter } from '../src/discord/interactions.js';
import { KEY_DISCORD_CONFIG, KEY_DISCORD_TOKEN } from '../src/discord/settings.js';
import { APP_ID, BOT_TOKEN, FakeDiscord, GUILD_ID } from './fake-discord.js';
import { ServerEnv, wait, waitFor, type EnvOptions } from './server-env.js';

const VIEWER = '100000000000000001';
const STARTER = '100000000000000002';
const MANAGER = '100000000000000003';
const STRANGER = '100000000000000666';
const OWNER_TOKEN = 'owner-secret-token-12345';

let env: ServerEnv;
let discord: FakeDiscord;
let logs: string[];

afterEach(async () => {
  await env.close();
});

const person = (userId: string, name: string, access: DiscordPerson['access'], servers: Server[]): DiscordPerson => ({ userId, name, access, servers: servers.map((server) => server.id) });

async function setup(options: EnvOptions = {}): Promise<void> {
  discord = new FakeDiscord();
  logs = [];
  env = await ServerEnv.create({ discord: discord.options(), logStream: { write: (chunk) => void logs.push(chunk) }, ...options, config: { logLevel: 'debug', ...options.config } });
}

const configure = async (body: Record<string, unknown>, headers: Record<string, string> = {}): Promise<{ status: number; body: { discord: DiscordBotView } }> => env.call('PATCH', '/api/system/discord', body, headers);
const view = async (): Promise<DiscordBotView> => (await env.call<{ discord: DiscordBotView }>('GET', '/api/system/discord')).body.discord;

async function online(extra: Record<string, unknown> = {}): Promise<void> {
  expect((await configure({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID, enabled: true, ...extra })).status).toBe(200);
  await waitFor(async () => (await view()).state.phase === 'connected', 5_000, 'connection');
}

// two servers the friends may use, and one they must never hear about
async function withFriends(extra: Record<string, unknown> = {}, first: Partial<NewServer> = {}): Promise<{ survival: Server; creative: Server; secret: Server }> {
  await setup();
  const survival = await env.addServer({ name: 'Survival', ...first });
  const creative = await env.addServer({ name: 'Creative' });
  const secret = await env.addServer({ name: 'Secret base' });
  await online({
    people: [person(VIEWER, 'Vera', 'view', [survival, creative]), person(STARTER, 'Stan', 'start', [survival, creative]), person(MANAGER, 'Mia', 'manage', [survival, creative])],
    ...extra,
  });
  return { survival, creative, secret };
}

const activity = async (): Promise<ActivityPage['entries']> => (await env.call<ActivityPage>('GET', '/api/activity')).body.entries;

describe('Discord bot: who may do what', () => {
  it('gives strangers, other places and missing rights the same answer, and does nothing for them', async () => {
    const { survival, secret } = await withFriends();
    const refused = [
      await discord.command(STRANGER, 'servers'),
      await discord.command(STRANGER, 'status', survival.id),
      await discord.command(STRANGER, 'start', survival.id),
      await discord.command(STRANGER, 'start', 'no-such-server'),
      // a listed person: a server that does not exist, one that is not theirs by id and by name, and rights that are missing
      await discord.command(VIEWER, 'status', 'no-such-server'),
      await discord.command(VIEWER, 'status', secret.id),
      await discord.command(VIEWER, 'status', 'Secret base'),
      await discord.command(VIEWER, 'start', survival.id),
      await discord.command(STARTER, 'start', secret.id),
      await discord.command(STARTER, 'stop', survival.id),
      await discord.command(STARTER, 'restart', survival.id),
      await discord.command(MANAGER, 'restart', secret.id),
      // a command that was never registered
      await discord.command(MANAGER, 'delete', survival.id),
      // the right person on another Discord server
      await discord.command(MANAGER, 'servers', undefined, { guild_id: '81384788765712385' }),
      await discord.command(MANAGER, 'start', survival.id, { guild_id: '81384788765712385' }),
      // and in a direct message, where Discord sends "user" and no "member"
      await discord.command(MANAGER, 'start', survival.id, { guild_id: undefined, member: undefined, user: { id: MANAGER } }),
    ];
    for (const answer of refused) expect(answer).toEqual({ first: { type: 5, data: { flags: 64 } }, text: REFUSAL, public: [] });
    expect(env.spawner.calls).toHaveLength(0);
    expect((await activity()).filter((entry) => entry.actorKind === 'discord')).toEqual([]);
  });

  it('does not believe a name, a role or a permission in the message', async () => {
    const { survival } = await withFriends();
    const answer = await discord.command(STRANGER, 'start', survival.id, {
      member: { user: { id: STRANGER, username: 'Mia', global_name: MANAGER }, nick: 'Mia', permissions: '9007199254740991', roles: [MANAGER] },
      user: { id: MANAGER },
    });
    expect(answer.text).toBe(REFUSAL);
    expect(env.spawner.calls).toHaveLength(0);
  });

  it('suggests only servers the person may use with this command, and nothing to anybody else', async () => {
    const { survival, creative } = await withFriends();
    const both = [
      { name: 'Survival', value: survival.id },
      { name: 'Creative', value: creative.id },
    ];
    expect(await discord.suggestions(VIEWER, 'status')).toEqual(both);
    expect(await discord.suggestions(STARTER, 'start', 'CREA')).toEqual([both[1]]);
    expect(await discord.suggestions(STARTER, 'start', 'secret')).toEqual([]);
    expect(await discord.suggestions(VIEWER, 'start')).toEqual([]);
    expect(await discord.suggestions(STARTER, 'stop')).toEqual([]);
    expect(await discord.suggestions(STRANGER, 'status')).toEqual([]);
    expect(await discord.suggestions(MANAGER, 'status', '', { guild_id: '81384788765712385' })).toEqual([]);
    expect(await discord.suggestions(MANAGER, 'status', '', { guild_id: undefined, member: undefined, user: { id: MANAGER } })).toEqual([]);
  });

  it('starts, stops and restarts through the process manager and names the person in the activity log', async () => {
    const { survival } = await withFriends();
    expect((await discord.command(STARTER, 'start', survival.id)).text).toBe('**Survival** is starting.');
    await env.waitState(survival.id, 'online');
    expect((await discord.command(STARTER, 'start', survival.id)).text).toBe('The server is already running or starting.');
    expect((await discord.command(VIEWER, 'servers')).text).toBe('**Survival**: online, 0 players\n**Creative**: offline');
    expect((await discord.command(VIEWER, 'status', 'survival')).text).toMatch(/^\*\*Survival\*\* \(Minecraft.*\): online, 0 players, running since <t:\d+:R>$/);
    expect((await discord.command(MANAGER, 'restart', survival.id)).text).toBe('**Survival** is starting again.');
    await env.waitState(survival.id, 'online');
    expect((await discord.command(MANAGER, 'stop', survival.id)).text).toBe('**Survival** is stopping.');
    await env.waitState(survival.id, 'offline');
    expect((await discord.command(MANAGER, 'stop', survival.id)).text).toBe('The server is not running.');
    const entries = (await activity()).filter((entry) => entry.actorKind === 'discord').map(({ actorName, action, serverId }) => ({ actorName, action, serverId }));
    const by = (name: string, id: string, verb: string): object => ({ actorName: `Discord: ${name} (${id})`, action: `POST /api/servers/:serverId/${verb}`, serverId: survival.id });
    expect(entries).toEqual([by('Mia', MANAGER, 'stop'), by('Mia', MANAGER, 'restart'), by('Stan', STARTER, 'start')]);
  });

  it('takes a right away at once, also between the suggestion and the command', async () => {
    const { survival, creative } = await withFriends();
    const [choice] = await discord.suggestions(STARTER, 'start', 'surv');
    expect(choice?.value).toBe(survival.id);
    await configure({ people: [person(STARTER, 'Stan', 'start', [creative])] });
    expect((await discord.command(STARTER, 'start', survival.id)).text).toBe(REFUSAL);
    // not listed any more, then switched off: the connection is gone and an event that still arrives does nothing
    expect((await discord.command(MANAGER, 'servers')).text).toBe(REFUSAL);
    const old = discord.socket;
    await configure({ enabled: false });
    expect(old.closedWith).toBe(1000);
    const before = discord.calls.length;
    old.dispatch('INTERACTION_CREATE', discord.interaction(STARTER, 'start', creative.id));
    await wait(50);
    expect(discord.calls.length).toBe(before);
    expect(env.spawner.calls).toHaveLength(0);
  });

  it('forgets the rights to a deleted server and follows a new name', async () => {
    const { survival, creative } = await withFriends();
    await env.call('PATCH', `/api/servers/${creative.id}`, { name: 'Building site' });
    expect((await discord.command(VIEWER, 'status', 'Creative')).text).toBe(REFUSAL);
    expect((await discord.command(VIEWER, 'status', 'building SITE')).text).toContain('**Building site**');
    expect((await env.call('DELETE', `/api/servers/${survival.id}?confirm=true&backups=delete`)).status).toBe(200);
    expect((await discord.command(VIEWER, 'status', survival.id)).text).toBe(REFUSAL);
    expect((await view()).people.map((entry) => entry.servers)).toEqual([[creative.id], [creative.id], [creative.id]]);
    const stored = await waitFor(async () => {
      const row = (await env.t.db.select().from(appSettings)).find((entry) => entry.key === KEY_DISCORD_CONFIG);
      return row !== undefined && !row.value.includes(survival.id) ? row.value : undefined;
    });
    expect(stored).toContain(creative.id);
  });

  it('asks back when a name fits several servers of the person', async () => {
    await setup();
    const one = await env.addServer({ name: 'Twin' });
    const two = await env.addServer({ name: 'twin' });
    const hidden = await env.addServer({ name: 'TWIN' });
    await online({ people: [person(STARTER, 'Stan', 'start', [one, two]), person(MANAGER, 'Mia', 'manage', [one])] });
    const suggested = await discord.suggestions(STARTER, 'start', 'twin');
    expect(suggested).toEqual([
      { name: 'Twin (Minecraft: Java Edition) #1', value: one.id },
      { name: 'twin (Minecraft: Java Edition) #2', value: two.id },
    ]);
    expect((await discord.command(STARTER, 'servers')).text).toContain('\\#2**: offline');
    // the text of a suggestion works as well when somebody types it
    expect((await discord.command(STARTER, 'status', suggested[1]?.name)).text).toContain('**twin**');
    expect(await discord.suggestions(MANAGER, 'start')).toEqual([{ name: 'Twin', value: one.id }]);
    expect((await discord.command(STARTER, 'start', 'Twin')).text).toContain('Several of your servers');
    // the person who sees only one of them does not learn that there are more
    expect((await discord.command(MANAGER, 'status', 'Twin')).text).toContain('**Twin**');
    expect(env.spawner.calls).toHaveLength(0);
    expect(hidden.name).toBe('TWIN');
  });
});

describe('Discord bot: floods, repeats and broken data', () => {
  it('ignores an interaction it has seen, and does nothing when Discord refuses the first answer', async () => {
    const { survival } = await withFriends();
    const interaction = discord.interaction(STARTER, 'start', survival.id);
    for (let index = 0; index < 5; index++) discord.socket.dispatch('INTERACTION_CREATE', interaction);
    await env.waitState(survival.id, 'online');
    expect(discord.callsTo(interaction.token)).toHaveLength(2);
    expect(env.spawner.calls).toHaveLength(1);

    // for example after a restart of WorldFoundry: "already acknowledged", or older than 3 seconds
    for (const status of [400, 404]) {
      discord.answer = (call) => (call.path.endsWith('/callback') ? new Response('{}', { status }) : undefined);
      const late = discord.interaction(MANAGER, 'stop', survival.id);
      discord.socket.dispatch('INTERACTION_CREATE', late);
      await waitFor(() => discord.callsTo(late.token).length > 0);
      await wait(50);
      expect(discord.callsTo(late.token)).toHaveLength(1);
    }
    expect(env.services.manager.status(survival.id).state).toBe('online');
  });

  it('limits the commands of each user, and goes silent when the flood does not end', async () => {
    const { creative } = await withFriends();
    for (let index = 0; index < LIMITS.commands.max; index++) await discord.command(STRANGER, 'servers');
    const over = discord.interaction(STRANGER, 'servers');
    discord.socket.dispatch('INTERACTION_CREATE', over);
    const told = await waitFor(() => discord.callsTo(over.token)[0]);
    expect(told.body).toMatchObject({ type: 4, data: { flags: 64, content: expect.stringContaining('too many') as string } });
    const before = discord.calls.length;
    for (let index = 0; index < 50; index++) discord.socket.dispatch('INTERACTION_CREATE', discord.interaction(STRANGER, 'servers'));
    await wait(50);
    expect(discord.calls.length).toBe(before);
    // others are not affected
    expect((await discord.command(VIEWER, 'status', creative.id)).text).toContain('**Creative**');
  });

  it('limits starting and stopping more tightly than looking', async () => {
    const { survival } = await withFriends();
    for (let index = 0; index < LIMITS.actions.max; index++) expect((await discord.command(MANAGER, 'stop', survival.id)).text).toBe('The server is not running.');
    expect((await discord.command(MANAGER, 'start', survival.id)).text).toContain('too many');
    expect(env.spawner.calls).toHaveLength(0);
    expect((await discord.command(MANAGER, 'status', survival.id)).text).toContain('offline');
  });

  it('runs one action per server at a time', async () => {
    const { survival } = await withFriends();
    await discord.command(MANAGER, 'start', survival.id);
    await env.waitState(survival.id, 'online');
    // the restart takes as long as the server needs to stop
    const restart = discord.command(MANAGER, 'restart', survival.id);
    await waitFor(() => env.services.manager.status(survival.id).state === 'stopping');
    expect((await discord.command(STARTER, 'start', survival.id)).text).toContain('already starting or stopping');
    expect((await restart).text).toBe('**Survival** is starting again.');
    expect(env.spawner.calls).toHaveLength(2);
  });

  it('survives broken and unknown data', async () => {
    const { creative } = await withFriends();
    const { socket } = discord;
    const before = discord.calls.length;
    for (const raw of ['', 'no json', '[]', 'null', '{"op":"0"}', '{"op":0,"t":5}', '{"op":99,"d":{}}', new Uint8Array(4), undefined]) socket.raw(raw);
    socket.dispatch('GUILD_CREATE', { id: GUILD_ID });
    socket.dispatch('MESSAGE_CREATE', { content: '/start Creative' });
    const good = discord.interaction(MANAGER, 'start', creative.id);
    for (const broken of [
      null,
      'text',
      {},
      { ...good, id: 5 },
      { ...good, id: '../../../users/@me' },
      { ...good, token: '' },
      { ...good, token: 'x'.repeat(5_000) },
      { ...good, application_id: '198622483471925249' },
      { ...good, member: { user: { id: { $ne: 1 } } } },
      { ...good, data: { name: 'x'.repeat(100) } },
      { ...good, data: { name: 'start', options: Array.from({ length: 100 }, () => ({ name: 'server', value: creative.id })) } },
      { ...good, type: 1 },
      { ...good, type: 3 },
      { ...good, type: 5 },
    ]) {
      socket.dispatch('INTERACTION_CREATE', broken);
    }
    await wait(50);
    expect(discord.calls.length).toBe(before);
    expect(discord.sockets).toHaveLength(1);
    // values that are no text count as no server
    for (const value of [5, null, { id: creative.id }, [creative.id], '', '   ']) {
      expect((await discord.command(MANAGER, 'start', undefined, { data: { name: 'start', options: [{ name: 'server', value }] } })).text).toBe(REFUSAL);
    }
    expect((await discord.command(STARTER, 'start', creative.id)).text).toBe('**Creative** is starting.');
  });

  it('refuses a command that was accepted just before the bot was switched off', async () => {
    const { survival } = await withFriends();
    const edits: string[] = [];
    const { services } = env;
    const handler = new InteractionHandler({
      applicationId: APP_ID,
      config: async () => ({ applicationId: APP_ID, guildId: GUILD_ID, enabled: false, announceStarts: false, people: [person(MANAGER, 'Mia', 'manage', [survival])] }),
      servers: async () => [survival],
      manager: services.manager,
      rest: { respond: async () => undefined, editOriginal: async (_app, _token, body) => void edits.push(body.content), followUp: async () => undefined },
      activity: services.activity,
      logger: env.app.log,
      now: Date.now,
    });
    await handler.handle(discord.interaction(MANAGER, 'start', survival.id));
    expect(edits).toEqual([REFUSAL]);
    expect(env.spawner.calls).toHaveLength(0);
  });

  it('keeps the number of remembered users small', () => {
    let now = 0;
    const limiter = new UserLimiter({ max: 2, windowMs: 100 }, () => now, 3);
    expect(limiter.hit('a')).toBe(1);
    expect(limiter.hit('a')).toBe(2);
    now = 100;
    expect(limiter.hit('a')).toBe(1);
    for (const id of ['b', 'c', 'd']) limiter.hit(id);
    // "a" was the oldest and had to go
    expect(limiter.hit('d')).toBe(2);
    expect(limiter.hit('a')).toBe(1);
  });
});

describe('Discord bot: what is shown on Discord', () => {
  it('escapes names, mentions nobody and stays within the limits', async () => {
    const evil = '@everyone **x** <@1> [a](http://evil.example) `# `';
    await setup();
    const server = await env.addServer({ name: evil });
    const others = await Promise.all(Array.from({ length: 40 }, (_, index) => env.addServer({ name: `${'_'.repeat(70)}${index}` })));
    await online({ announceStarts: true, people: [person(MANAGER, '@here *boss*', 'manage', [server]), person(VIEWER, 'Vera', 'view', others)] });
    const answer = await discord.command(MANAGER, 'start', server.id);
    const escaped = '\\@everyone \\*\\*x\\*\\* \\<\\@1\\> \\[a\\]\\(http\\://evil.example\\) \\`\\# \\`';
    expect(answer.text).toBe(`**${escaped}** is starting.`);
    expect(answer.public).toEqual([`**${escaped}** is starting (\\@here \\*boss\\*).`]);
    const messages = discord.calls.filter((call) => call.path.startsWith('/webhooks/'));
    expect(messages).toHaveLength(2);
    for (const message of messages) expect(message.body).toMatchObject({ allowed_mentions: { parse: [] } });

    const list = (await discord.command(VIEWER, 'servers')).text;
    expect(list.length).toBeLessThanOrEqual(2000);
    expect(list).toMatch(/and \d+ more$/);
    const choices = await discord.suggestions(VIEWER, 'status');
    expect(choices).toHaveLength(25);
    for (const choice of choices) expect(choice.name.length).toBeLessThanOrEqual(100);
  });

  it('tells the others about a start only when the owner wants it', async () => {
    const { survival } = await withFriends();
    expect((await discord.command(STARTER, 'start', survival.id)).public).toEqual([]);
  });

  it('tells servers with the same name apart, and has a word for a name that cannot be shown', () => {
    const long = 'x'.repeat(200);
    const list = [
      { id: '1', name: 'Base', game: 'valheim' },
      { id: '2', name: 'base', game: 'terraria' },
      { id: '3', name: long, game: 'minecraft' },
      { id: '4', name: long, game: 'minecraft' },
      { id: '5', name: '\ud800', game: 'minecraft' },
    ];
    const names = [...labels(list).values()];
    expect(names.slice(0, 2)).toEqual(['Base (Valheim)', 'base (Terraria)']);
    expect(names[4]).toBe('unknown');
    expect(new Set(names).size).toBe(5);
    for (const name of names) expect(name.length).toBeLessThanOrEqual(100);
  });

  it('mentions notes about a start without their content', async () => {
    const { survival } = await withFriends();
    const { manager } = env.services;
    const result = { status: manager.status(survival.id), warnings: ['Port 25565 and /srv/secret'], warningRefs: [null] };
    manager.start = async () => result;
    manager.restart = async () => result;
    const notes = 'There are notes about this start; the owner finds them in WorldFoundry.';
    expect((await discord.command(MANAGER, 'start', survival.id)).text).toBe(`**Survival** is starting. ${notes}`);
    expect((await discord.command(MANAGER, 'restart', survival.id)).text).toBe(`**Survival** is starting again. ${notes}`);
  });

  it('explains errors without ports, paths and other servers', async () => {
    const { survival, creative } = await withFriends();
    const { secret } = { secret: await env.addServer({ name: 'Hidden one', port: survival.port }) };
    await env.call('POST', `/api/servers/${secret.id}/start`);
    await env.waitState(secret.id, 'online');
    const taken = (await discord.command(STARTER, 'start', survival.id)).text;
    expect(taken).toBe('The server cannot start because its port is already in use. The owner can change that.');
    env.services.manager.start = () => Promise.reject(new Error(`EACCES ${env.serverDir(creative.id)} 192.168.1.20`));
    expect((await discord.command(STARTER, 'start', creative.id)).text).toBe('That did not work. The owner finds the reason in WorldFoundry.');
  });
});

describe('Discord bot: settings', () => {
  it('is off until the owner switches it on, and needs everything first', async () => {
    await setup();
    expect(await view()).toEqual({ tokenSet: false, tokenHint: null, applicationId: null, guildId: null, enabled: false, announceStarts: false, people: [], inviteUrl: null, state: { phase: 'off', botName: null, problem: null, retryAt: null } });
    for (const body of [{ enabled: true }, { enabled: true, token: BOT_TOKEN }, { enabled: true, applicationId: APP_ID, guildId: GUILD_ID }]) {
      expect((await env.call<{ error: { code: string } }>('PATCH', '/api/system/discord', body)).body.error.code).toBe('DISCORD_INCOMPLETE');
    }
    expect((await env.call<{ error: { code: string } }>('POST', '/api/system/discord/test')).body.error.code).toBe('DISCORD_INCOMPLETE');
    expect((await view()).tokenSet).toBe(false);
    await configure({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID });
    await wait(50);
    expect(discord.calls).toHaveLength(0);
    expect((await view()).inviteUrl).toBe(`https://discord.com/oauth2/authorize?client_id=${APP_ID}&scope=bot+applications.commands&permissions=0`);
  });

  it('rejects wrong values without repeating them', async () => {
    await setup();
    const twice = [person(VIEWER, 'A', 'view', []), person(VIEWER, 'B', 'manage', [])];
    for (const body of [{ token: 'short-secret-value' }, { token: `${BOT_TOKEN}\r\nX-Evil: 1` }, { applicationId: '12' }, { guildId: '1; DROP' }, { people: twice }, { people: [{ ...twice[0], access: 'owner' }] }]) {
      const res = await env.app.inject({ method: 'PATCH', url: '/api/system/discord', payload: body });
      expect(res.statusCode).toBe(400);
      expect(res.body).not.toContain('short-secret-value');
      expect(res.body).not.toContain(BOT_TOKEN);
    }
  });

  it('is only for the owner, and not for another website', async () => {
    await setup({ authToken: OWNER_TOKEN });
    const owner = { authorization: `Bearer ${OWNER_TOKEN}` };
    const cookies: Record<string, string> = {};
    for (const role of ['operator', 'guest']) {
      const password = `long-password-of-${role}`;
      expect((await env.call('POST', '/api/auth/users', { name: `Friend ${role}`, password, role, servers: null }, owner)).status).toBeLessThan(300);
      const login = await env.call('POST', '/api/auth/login', { username: `Friend ${role}`, password });
      expect(login.status).toBe(200);
      cookies[role] = String([login.headers['set-cookie']].flat()[0]).split(';')[0] ?? '';
    }
    const requests = [
      ['GET', '/api/system/discord'],
      ['PATCH', '/api/system/discord'],
      ['DELETE', '/api/system/discord'],
      ['POST', '/api/system/discord/test'],
    ] as const;
    for (const [method, url] of requests) {
      const body = method === 'PATCH' ? { enabled: false } : undefined;
      expect((await env.call(method, url, body)).status).toBe(401);
      for (const cookie of Object.values(cookies)) expect((await env.call(method, url, body, { cookie })).status).toBe(403);
      if (method !== 'GET') expect((await env.call(method, url, body, { ...owner, origin: 'https://evil.example' })).status).toBe(403);
    }
    expect((await env.call('GET', '/api/system/discord', undefined, owner)).status).toBe(200);
  });

  it('never shows the token: not in answers, events, logs, errors, the activity log or the database', async () => {
    await setup();
    const events: string[] = [];
    env.services.bus.subscribe((event) => void events.push(JSON.stringify(event)));
    const server = await env.addServer({ name: 'Survival' });
    const answers: unknown[] = [];
    // Discord down and the error repeats everything it was given
    discord.answer = (call) => new Error(`connect failed ${call.auth} ${call.path}`);
    answers.push((await configure({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID, enabled: true, people: [person(MANAGER, 'Mia', 'manage', [server])] })).body);
    answers.push((await env.call('POST', '/api/system/discord/test')).body);
    await waitFor(async () => (await view()).state.problem === 'unreachable');
    discord.answer = () => undefined;
    await waitFor(async () => (await view()).state.phase === 'connected');
    await discord.command(MANAGER, 'start', server.id);
    discord.answer = (call) => (call.method === 'PATCH' ? new Error(`failed ${call.path}`) : undefined);
    const lost = discord.interaction(MANAGER, 'servers');
    discord.socket.dispatch('INTERACTION_CREATE', lost);
    await waitFor(() => logs.some((entry) => entry.includes('could not be answered')));
    discord.answer = () => undefined;
    answers.push(await view(), await activity(), (await env.call('POST', '/api/system/discord/test')).body);
    const rows = await env.t.db.select().from(appSettings);
    const everything = JSON.stringify([answers, events, logs, rows]);
    expect(everything).not.toContain(BOT_TOKEN);
    expect(everything).not.toContain(BOT_TOKEN.slice(20, 50));
    // the tokens of interactions let anybody answer in the name of the bot
    expect(everything).not.toContain('interaction-token-');
    expect((await view()).tokenHint).toBe(BOT_TOKEN.slice(-4));
    expect(rows.find((row) => row.key === KEY_DISCORD_TOKEN)?.value).toMatch(/^enc:v1:/);
    // and Discord gets it only where it is needed
    for (const call of discord.calls) if (/^\/(interactions|webhooks)\//.test(call.path)) expect(call.auth).toBeNull();
  });

  it('removes token, rights and connection together, and the commands on Discord', async () => {
    await withFriends();
    const { socket } = discord;
    const res = await env.call<{ discord: DiscordBotView }>('DELETE', '/api/system/discord');
    expect(res.body.discord).toMatchObject({ tokenSet: false, tokenHint: null, applicationId: null, enabled: false, people: [], state: { phase: 'off' } });
    expect(socket.closedWith).toBe(1000);
    expect((await env.t.db.select().from(appSettings)).filter((row) => row.key.startsWith('discord.'))).toEqual([]);
    await waitFor(() => discord.calls.some((call) => call.method === 'PUT' && Array.isArray(call.body) && call.body.length === 0));
    await wait(50);
    expect(discord.sockets).toHaveLength(1);
  });

  it('counts damaged settings and a token of another key file as no rights', async () => {
    const { survival } = await withFriends();
    await env.services.discord.shutdown();
    await env.t.db.update(appSettings).set({ value: '{"enabled":true,"people":"all"}' });
    expect(await view()).toMatchObject({ enabled: false, people: [] });
    await env.t.db.update(appSettings).set({ value: JSON.stringify({ applicationId: APP_ID, guildId: GUILD_ID, enabled: true, announceStarts: false, people: [person(MANAGER, 'Mia', 'manage', [survival])] }) });
    const row = (await env.t.db.select().from(appSettings)).find((entry) => entry.key === KEY_DISCORD_TOKEN);
    expect(row).toBeDefined();
    const { eq } = await import('drizzle-orm');
    await env.t.db.update(appSettings).set({ value: `enc:v1:${Buffer.alloc(60, 7).toString('base64')}` }).where(eq(appSettings.key, KEY_DISCORD_TOKEN));
    env.services.discord.start();
    await waitFor(async () => (await view()).state.problem === 'secret');
    expect(await view()).toMatchObject({ tokenSet: true, tokenHint: null, state: { phase: 'error' } });
  });

  it('says that something is missing when the bot is removed while a test starts', async () => {
    await setup();
    await configure({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID });
    const { settings } = env.services.discord as unknown as { settings: { token: () => Promise<string | null> } };
    settings.token = async () => null;
    const res = await env.call<{ error: { code: string } }>('POST', '/api/system/discord/test');
    expect(res).toMatchObject({ status: 422, body: { error: { code: 'DISCORD_INCOMPLETE' } } });
    expect(discord.calls).toHaveLength(0);
  });

  it('tests the settings and names what is wrong', async () => {
    await setup();
    const test = async (): Promise<DiscordTestResult> => (await env.call<{ result: DiscordTestResult }>('POST', '/api/system/discord/test')).body.result;
    await configure({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID });
    expect(await test()).toEqual({ ok: true, botName: 'Test Bot', problem: null });
    await configure({ guildId: '81384788765712385' });
    expect(await test()).toEqual({ ok: false, botName: 'Test Bot', problem: 'guild' });
    await configure({ applicationId: '198622483471925249' });
    expect((await test()).problem).toBe('application');
    await configure({ token: BOT_TOKEN.replace('real', 'good') });
    expect((await test()).problem).toBe('token');
    discord.answer = (call) => (call.path === '/applications/@me' ? new Response(JSON.stringify({ id: APP_ID, name: 'Test Bot', interactions_endpoint_url: 'https://example.org' })) : undefined);
    await configure({ applicationId: APP_ID });
    expect((await test()).problem).toBe('endpoint');
    discord.answer = () => new Response('{}', { status: 429, headers: { 'Retry-After': '30' } });
    expect((await test()).problem).toBe('rateLimited');
  });
});
