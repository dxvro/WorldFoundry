import { afterEach, describe, expect, it } from 'vitest';
import type { DiscordBotView } from '../src/contract.js';
import { gatewayAddress, GATEWAY_TIMINGS } from '../src/discord/gateway.js';
import { DiscordRest } from '../src/discord/rest.js';
import { APP_ID, BOT_TOKEN, FakeDiscord, GUILD_ID } from './fake-discord.js';
import { ServerEnv, wait, waitFor } from './server-env.js';

let env: ServerEnv;
let discord: FakeDiscord;

afterEach(async () => {
  await env.close();
});

const view = async (): Promise<DiscordBotView> => (await env.call<{ discord: DiscordBotView }>('GET', '/api/system/discord')).body.discord;

async function start(prepare: (fake: FakeDiscord) => void = () => undefined, timings: Parameters<FakeDiscord['options']>[0] = {}, random = 0.5): Promise<void> {
  discord = new FakeDiscord();
  prepare(discord);
  env = await ServerEnv.create({ discord: { ...discord.options(timings), random: () => random } });
  const res = await env.call('PATCH', '/api/system/discord', { token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID, enabled: true });
  expect(res.status).toBe(200);
}

const connected = (): Promise<boolean> => waitFor(async () => (await view()).state.phase === 'connected', 5_000, 'connection');
const patch = async (input: Record<string, unknown>): Promise<void> => {
  expect((await env.call('PATCH', '/api/system/discord', input)).status).toBe(200);
};
// how many commands each registration and removal had, in the order Discord got them
const puts = (): number[] => discord.calls.filter((call) => call.method === 'PUT').map((call) => (call.body as unknown[]).length);
const never = new Promise<void>(() => undefined);
const COMMANDS_PATH = `/applications/${APP_ID}/guilds/${GUILD_ID}/commands`;
const OTHER_GUILD = '290926798626357888';
const sockets = (count: number): Promise<boolean> => waitFor(() => discord.sockets.length >= count, 5_000, `connection ${count}`);

describe('Discord gateway', () => {
  it('registers the commands for one Discord server and identifies without intents', async () => {
    await start();
    await connected();
    expect(discord.calls.map((call) => `${call.method} ${call.path}`)).toEqual(['GET /applications/@me', `PUT /applications/${APP_ID}/guilds/${GUILD_ID}/commands`, 'GET /gateway/bot']);
    const commands = discord.calls[1]?.body as Array<{ name: string; description: string; options: Array<{ autocomplete: boolean; required: boolean }> }>;
    expect(commands.map((command) => command.name)).toEqual(['servers', 'status', 'start', 'stop', 'restart']);
    for (const command of commands.slice(1)) expect(command.options).toMatchObject([{ type: 3, name: 'server', autocomplete: true, required: true }]);
    expect(discord.socket.address).toBe('wss://gateway.discord.gg/?v=10&encoding=json');
    expect(discord.socket.sent).toEqual([{ op: 2, d: { token: BOT_TOKEN, intents: 0, properties: { os: process.platform, browser: 'WorldFoundry', device: 'WorldFoundry' } } }]);
    expect((await view()).state).toEqual({ phase: 'connected', botName: 'Test*Bot', problem: null, retryAt: null });
  });

  it('accepts only encrypted addresses of Discord', () => {
    expect(gatewayAddress('wss://gateway-us-east1-b.discord.gg')).toBe('wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json');
    for (const bad of ['ws://gateway.discord.gg', 'https://gateway.discord.gg', 'wss://discord.gg.evil.example', 'wss://evildiscord.gg', 'wss://gateway.discord.gg:8443', 'wss://a:@gateway.discord.gg', 'wss://evil.example/?x=.discord.gg', 'wss://evil.example#.discord.gg', 'nothing', '']) {
      expect(gatewayAddress(bad), bad).toBeNull();
    }
  });

  it('does not connect to another address, also not to resume', async () => {
    await start((fake) => {
      fake.gatewayUrl = 'wss://gateway.evil.example/';
    });
    await waitFor(async () => (await view()).state.problem === 'gateway');
    expect(discord.sockets).toHaveLength(0);
    discord.gatewayUrl = 'wss://gateway.discord.gg/';
    discord.resumeUrl = 'wss://resume.evil.example';
    await connected();
    discord.socket.drop(1006);
    await sockets(2);
    expect(discord.socket.address).toContain('wss://gateway.discord.gg/');
    await waitFor(() => discord.socket.ops(2).length === 1);
  });

  it('sends the first heartbeat after a random part of the interval, then regularly with the last sequence number', async () => {
    await start(
      (fake) => {
        fake.heartbeatMs = 200;
      },
      {},
      0.1,
    );
    await connected();
    await waitFor(() => discord.socket.ops(1).length === 1);
    const first = Date.now();
    discord.socket.dispatch('TYPING_START', {});
    await waitFor(() => discord.socket.ops(1).length === 3);
    expect(Date.now() - first).toBeGreaterThanOrEqual(300);
    expect(discord.socket.ops(1).map((frame) => frame.d)).toEqual([1, 2, 2]);
    // Discord may ask for one at any time
    discord.socket.frame({ op: 1, d: null });
    expect(discord.socket.ops(1)).toHaveLength(4);
    expect(discord.sockets).toHaveLength(1);
  });

  it('leaves a connection without heartbeat answers and resumes the session', async () => {
    await start((fake) => {
      fake.heartbeatMs = 60;
    });
    await connected();
    discord.acknowledges = false;
    const dead = discord.socket;
    await sockets(2);
    // not 1000 or 1001: those would end the session
    expect(dead.closedWith).toBe(4000);
    discord.acknowledges = true;
    expect(discord.socket.address).toBe('wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json');
    await waitFor(() => discord.socket.ops(6).length === 1);
    expect(discord.socket.ops(6)[0]?.d).toEqual({ token: BOT_TOKEN, session_id: 'session-1', seq: 1 });
    expect(discord.socket.ops(2)).toHaveLength(0);
    // a dead connection cannot come back
    dead.dispatch('READY', {});
    dead.drop(4004);
    await connected();
    expect(discord.callsTo('/gateway/bot')).toHaveLength(1);
  });

  it('resumes when Discord asks for it, and starts anew when the session is gone', async () => {
    await start();
    await connected();
    discord.socket.frame({ op: 7, d: null });
    await sockets(2);
    await waitFor(() => discord.socket.ops(6).length === 1);
    await connected();
    // a session Discord does not know any more
    discord.socket.frame({ op: 9, d: false });
    await sockets(3);
    await waitFor(() => discord.socket.ops(2).length === 1);
    await connected();
    for (const [index, code] of [4007, 4009].entries()) {
      discord.socket.drop(code);
      await sockets(4 + index);
      await waitFor(() => discord.socket.ops(2).length === 1);
      await connected();
    }
    // a resume that fails is not repeated
    discord.resumes = false;
    discord.socket.drop(4000);
    await sockets(6);
    await waitFor(() => discord.socket.ops(6).length === 1);
    discord.socket.drop(1006);
    await sockets(7);
    await waitFor(() => discord.socket.ops(2).length === 1);
    // the commands are registered once
    expect(discord.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);
  });

  it.each([
    [4004, 'token'],
    [4010, 'gateway'],
    [4011, 'gateway'],
    [4012, 'gateway'],
    [4013, 'intents'],
    [4014, 'intents'],
  ] as const)('stops at close code %i until the settings change', async (code, problem) => {
    await start();
    await connected();
    discord.socket.drop(code);
    expect((await view()).state).toMatchObject({ phase: 'error', problem, retryAt: null });
    await wait(100);
    expect(discord.sockets).toHaveLength(1);
    await env.call('PATCH', '/api/system/discord', { enabled: false });
    await env.call('PATCH', '/api/system/discord', { enabled: true });
    await connected();
  });

  it('stops at a refused token without opening a connection', async () => {
    await start((fake) => {
      fake.answer = () => new Response('{}', { status: 401 });
    });
    await waitFor(async () => (await view()).state.problem === 'token');
    await wait(100);
    expect(discord.calls).toHaveLength(1);
    expect(discord.sockets).toHaveLength(0);
  });

  it('waits for the invitation and looks again later', async () => {
    await start((fake) => {
      fake.answer = (call) => (call.method === 'PUT' ? new Response('{"code":50001}', { status: 403 }) : undefined);
    });
    const { state } = await waitFor(async () => {
      const current = await view();
      return current.state.problem === 'guild' ? current : undefined;
    });
    expect((state.retryAt ?? 0) - Date.now()).toBeGreaterThan(50_000);
    expect(discord.sockets).toHaveLength(0);
    // the test button does not wait
    discord.answer = () => undefined;
    expect((await env.call('POST', '/api/system/discord/test')).body).toMatchObject({ result: { ok: true } });
    await connected();
  });

  it('waits longer and longer, and never uses up the new sessions of the day', async () => {
    await start(undefined, { delaysMs: [20, 80, 320] });
    await connected();
    const times: number[] = [];
    for (let round = 1; round <= 3; round++) {
      const at = Date.now();
      discord.socket.drop(4009);
      await sockets(round + 1);
      times.push(Date.now() - at);
      await connected();
    }
    // connected in between, but not for long enough to start from the beginning
    expect(times[1]).toBeGreaterThanOrEqual(55);
    expect(times[2]).toBeGreaterThanOrEqual(235);
    discord.remaining = 5;
    discord.socket.drop(4009);
    await waitFor(async () => (await view()).state.problem === 'rateLimited');
    expect(((await view()).state.retryAt ?? 0) - Date.now()).toBeGreaterThan(14_000_000);
    expect(discord.sockets).toHaveLength(4);

    // even a connection that always breaks right after it became stable stays far below 1000 a day
    expect((24 * 3600_000) / (GATEWAY_TIMINGS.stableMs + (GATEWAY_TIMINGS.delaysMs[0] ?? 0) / 2)).toBeLessThan(200);
    expect((24 * 3600_000) / ((GATEWAY_TIMINGS.delaysMs.at(-1) ?? 0) / 2)).toBeLessThan(600);
  });

  it('gives up on a connection that says nothing', async () => {
    await start(
      (fake) => {
        fake.greets = false;
      },
      { helloMs: 40 },
    );
    await sockets(3);
    expect(discord.sockets[0]?.closedWith).toBe(4000);
    expect(discord.sockets[0]?.sent).toEqual([]);
    discord.greets = true;
    await connected();
  });

  it('tries again when a connection cannot be opened (an error without a close event)', async () => {
    await start((fake) => {
      fake.greets = false;
    }, { helloMs: 60_000 });
    await sockets(1);
    discord.greets = true;
    discord.socket.onerror?.({});
    await sockets(2);
    await connected();
    expect(discord.sockets).toHaveLength(2);
    // an error of an open connection waits for the close code
    discord.socket.onerror?.({});
    discord.socket.drop(4004);
    expect((await view()).state.problem).toBe('token');
  });

  it('gives up on a connection that greets and answers heartbeats but never gets ready', async () => {
    await start(
      (fake) => {
        fake.readies = false;
        fake.heartbeatMs = 20;
      },
      { readyMs: 80 },
    );
    await sockets(2);
    expect(discord.sockets[0]?.closedWith).toBe(4000);
    expect(discord.sockets[0]?.ops(1).length).toBeGreaterThan(0);
    discord.readies = true;
    await connected();
    // the same for a resume that gets no answer: after it only a new session helps
    discord.resumes = false;
    const count = discord.sockets.length;
    discord.socket.drop(1006);
    await sockets(count + 2);
    expect(discord.sockets[count]?.ops(6)).toHaveLength(1);
    await connected();
    // and a connection that is ready stays
    await wait(200);
    expect(discord.sockets).toHaveLength(count + 2);
  });

  it('does not wait longer when the clock of the computer is set back', async () => {
    await start(undefined, { identifyGapMs: 60 });
    await connected();
    discord.now = () => Date.now() - 24 * 3600_000;
    discord.socket.drop(4009);
    await sockets(2);
    await connected();
  });

  it('reads the wait from the body without a header, and blocks everything only for a global limit', async () => {
    await start();
    for (const [flag, blocked] of [['false', false], [undefined, false], ['true', true]] as const) {
      const fake = new FakeDiscord();
      fake.answer = (call) => (call.path === '/applications/@me' ? new Response('{"retry_after":30.5}', { status: 429, headers: flag === undefined ? {} : { 'X-RateLimit-Global': flag } }) : undefined);
      const rest = new DiscordRest({ fetch: fake.fetch, clock: () => 0 });
      await expect(rest.application(BOT_TOKEN)).rejects.toMatchObject({ problem: 'rateLimited', retryAfterMs: 30_500 });
      if (blocked) await expect(rest.gateway(BOT_TOKEN)).rejects.toMatchObject({ problem: 'rateLimited', retryAfterMs: 30_500 });
      else await expect(rest.gateway(BOT_TOKEN)).resolves.toMatchObject({ url: fake.gatewayUrl });
      expect(fake.calls).toHaveLength(blocked ? 1 : 2);
    }
  });

  it('removes the commands when the bot is switched off, before it registers them again, and not when WorldFoundry ends', async () => {
    await start();
    await connected();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const registered = (): number[] => discord.calls.filter((call) => call.method === 'PUT').map((call) => (call.body as unknown[]).length);
    // Discord takes its time for the removal; the switch does not wait
    const { discord: service } = env.services;
    const options = (service as unknown as { fetch: typeof fetch }).fetch;
    (service as unknown as { fetch: typeof fetch }).fetch = async (input, init) => {
      if (init?.method === 'PUT' && init.body === '[]') await held;
      return options(input, init);
    };
    expect((await env.call<{ discord: DiscordBotView }>('PATCH', '/api/system/discord', { enabled: false })).body.discord.state.phase).toBe('off');
    expect((await env.call('PATCH', '/api/system/discord', { enabled: true })).status).toBe(200);
    await wait(60);
    expect(registered()).toEqual([5]);
    release();
    await connected();
    expect(registered()).toEqual([5, 0, 5]);
    await env.app.close();
    await wait(30);
    expect(registered()).toEqual([5, 0, 5]);
  });

  it('does not register the commands any more when it is switched off while it connects', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await start((fake) => {
      fake.held = { path: '/applications/@me', until: held };
    });
    await waitFor(() => discord.calls.some((call) => call.path === '/applications/@me'));
    await env.call('PATCH', '/api/system/discord', { enabled: false });
    release();
    await wait(60);
    expect(discord.calls.filter((call) => call.method === 'PUT').map((call) => call.body)).toEqual([[]]);
    expect(discord.sockets).toHaveLength(0);
  });

  // Discord needs long for a registration and is quick with a removal
  const slowRegistration = (fake: FakeDiscord): void => {
    fake.delayMs = (call) => (call.method !== 'PUT' ? 0 : (call.body as unknown[]).length > 0 ? 80 : 5);
  };

  it.each([
    ['switched off', () => patch({ enabled: false })],
    ['removed', async () => void expect((await env.call('DELETE', '/api/system/discord')).status).toBe(200)],
  ])('leaves no commands behind when it is %s while Discord registers them', async (_name, end) => {
    await start(slowRegistration);
    await waitFor(() => puts().length === 1);
    await end();
    expect(discord.commands).toEqual([]);
    await wait(200);
    expect(puts()).toEqual([5, 0]);
    expect(discord.commands).toEqual([]);
    expect(discord.sockets).toHaveLength(0);
  });

  it('has its commands after it was switched off and on again quickly', async () => {
    await start(slowRegistration);
    await waitFor(() => puts().length === 1);
    await patch({ enabled: false });
    await patch({ enabled: true });
    await connected();
    await wait(120);
    expect(puts()).toEqual([5, 0, 5]);
    expect(discord.commands).toHaveLength(5);

    // off, on and off again: only the last one counts, and nothing is registered for the one in between
    await Promise.all([patch({ enabled: false }), patch({ enabled: true }), patch({ enabled: false })]);
    await wait(250);
    expect(puts().at(-1)).toBe(0);
    expect(discord.commands).toEqual([]);
  });

  it('registers nothing for a connection that was switched off while it waited for a removal', async () => {
    await start();
    await connected();
    // the first removal ends only after the bot was switched off again, however slow the computer is
    let release: () => void = () => undefined;
    discord.held = { path: COMMANDS_PATH, until: new Promise<void>((resolve) => (release = resolve)) };
    await patch({ enabled: false });
    await patch({ enabled: true });
    await waitFor(() => discord.callsTo('/applications/@me').length === 2);
    await patch({ enabled: false });
    release();
    await waitFor(() => puts().length >= 3 && discord.waiting === 0);
    await wait(100);
    expect(puts()).toEqual([5, 0, 0]);
    expect(discord.commands).toEqual([]);
  });

  it('keeps the commands of a new set-up that follows right after the bot was removed', async () => {
    await start((fake) => {
      // the removal is the slow one here
      fake.delayMs = (call) => (call.method === 'PUT' && (call.body as unknown[]).length === 0 ? 60 : 0);
    });
    await connected();
    const removed = env.services.discord.remove();
    const added = env.services.discord.update({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID, enabled: true });
    await Promise.all([removed, added]);
    await connected();
    await wait(120);
    expect(puts()).toEqual([5, 0, 5]);
    expect(discord.commands).toHaveLength(5);
  });

  it('asks Discord for nothing when an id changes while the bot is off', async () => {
    await start();
    await connected();
    await patch({ enabled: false });
    await waitFor(() => puts().length === 2);
    const count = discord.calls.length;
    await patch({ guildId: OTHER_GUILD });
    await patch({ applicationId: '290926798626357777' });
    await wait(60);
    expect(discord.calls).toHaveLength(count);
  });

  it('removes the commands from the old Discord server with the token of that time', async () => {
    await start();
    await connected();
    const newToken = `${BOT_TOKEN.slice(0, -4)}wxyz`;
    const { discord: service } = env.services;
    await Promise.all([service.update({ token: newToken }), service.update({ guildId: OTHER_GUILD })]);
    await waitFor(() => puts().includes(0));
    expect(discord.calls.filter((call) => call.method === 'PUT' && (call.body as unknown[]).length === 0)).toMatchObject([{ path: COMMANDS_PATH, auth: `Bot ${newToken}` }]);
  });

  it.each([
    ['a removal', () => patch({ enabled: false }), COMMANDS_PATH],
    ['a removal that a new connection waits for', async () => {
      await patch({ enabled: false });
      await patch({ enabled: true });
      await wait(30);
    }, COMMANDS_PATH],
    ['a test', async () => void env.services.discord.test(), '/applications/@me'],
  ])('ends with WorldFoundry during %s that Discord never answers', async (_name, begin, path) => {
    await start();
    await connected();
    discord.held = { path, until: never };
    await begin();
    await waitFor(() => discord.waiting > 0);
    const at = Date.now();
    await env.services.discord.shutdown();
    expect(Date.now() - at).toBeLessThan(3_000);
    expect(discord.waiting).toBe(0);
    const calls = discord.calls.length;
    // a change that comes in afterwards sends nothing any more
    await env.services.discord.update({ enabled: true });
    await env.services.discord.remove();
    await wait(60);
    expect(discord.calls).toHaveLength(calls);
    expect(discord.sockets).toHaveLength(1);
  });

  it('gives a removal that is under way a moment at the end of WorldFoundry', async () => {
    await start((fake) => {
      fake.delayMs = (call) => (call.method === 'PUT' && (call.body as unknown[]).length === 0 ? 100 : 0);
    });
    await connected();
    await patch({ enabled: false });
    await env.services.discord.shutdown();
    expect(discord.commands).toEqual([]);
  });

  it('leaves no timer behind on a connection whose heartbeat cannot be sent', async () => {
    await start((fake) => {
      fake.heartbeatMs = 40;
    });
    await connected();
    const { running } = env.services.discord as unknown as { running: { gateway: { connection: { timers: Set<unknown> } } } };
    const { connection } = running.gateway;
    expect(connection.timers.size).toBeGreaterThan(0);
    discord.socket.send = () => {
      throw new Error('closed');
    };
    await sockets(2);
    expect(connection.timers.size).toBe(0);
  });

  it('keeps to the rate limit Discord names', async () => {
    let refused = true;
    await start((fake) => {
      fake.answer = (call) => (call.path === '/gateway/bot' && refused ? new Response('{"retry_after":0.4,"global":false}', { status: 429, headers: { 'Retry-After': '0.4' } }) : undefined);
    });
    await waitFor(async () => (await view()).state.problem === 'rateLimited');
    await wait(150);
    expect(discord.callsTo('/gateway/bot')).toHaveLength(1);
    refused = false;
    await connected();
    expect(discord.callsTo('/gateway/bot')).toHaveLength(2);
  });

  it('does not hold up the start of WorldFoundry, and ends with it', async () => {
    await start((fake) => {
      fake.answer = () => new Error('no network');
    });
    const server = await env.addServer();
    expect((await env.call('POST', `/api/servers/${server.id}/start`)).status).toBe(200);
    await env.waitState(server.id, 'online');
    discord.answer = () => undefined;
    await connected();
    const { socket } = discord;
    await env.app.close();
    expect(socket.closedWith).toBe(1000);
    const count = discord.sockets.length;
    socket.drop(1006);
    socket.dispatch('INTERACTION_CREATE', discord.interaction('100000000000000001', 'servers'));
    await wait(60);
    expect(discord.sockets.length).toBe(count);
    expect(discord.callsTo('/interactions/')).toHaveLength(0);
  });

  it('connects at the start of WorldFoundry when it is switched on, without waiting for Discord', async () => {
    discord = new FakeDiscord();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { fetch: answer } = discord;
    env = await ServerEnv.create({
      discord: { ...discord.options(), fetch: async (input, init) => held.then(() => answer(input, init)) },
      prepare: async ({ t, config }) => {
        const { DiscordSettings } = await import('../src/discord/settings.js');
        const { SecretBox } = await import('../src/settings/secrets.js');
        await new DiscordSettings(t.db, SecretBox.inDataDir(config.dataDir)).update({ token: BOT_TOKEN, applicationId: APP_ID, guildId: GUILD_ID, enabled: true });
      },
    });
    expect((await env.call('GET', '/api/health')).status).toBe(200);
    await waitFor(async () => (await view()).state.phase === 'connecting');
    release();
    await connected();
  });
});
