import { afterEach, describe, expect, it } from 'vitest';
import type { SessionView } from '../src/contract.js';
import { ServerEnv } from './server-env.js';

const TOKEN = 'machine-token-123';
const owner = { authorization: `Bearer ${TOKEN}` };
const FIREFOX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

const cookieOf = (headers: Record<string, unknown>): string => {
  const header = headers['set-cookie'];
  return (Array.isArray(header) ? String(header[0]) : String(header)).split(';')[0] ?? '';
};

describe('signed-in browsers', () => {
  let env: ServerEnv;
  afterEach(async () => {
    await env?.close();
  });

  it('are listed for the owner with who, browser and address, and can be signed out one by one', async () => {
    env = await ServerEnv.create({ authToken: TOKEN });
    await env.call('POST', '/api/auth/users', { name: 'Ann', password: 'ann-password-1', role: 'operator' }, owner);
    const mine = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { password: TOKEN }, { 'user-agent': FIREFOX })).headers) };
    const ann = { cookie: cookieOf((await env.call('POST', '/api/auth/login', { username: 'Ann', password: 'ann-password-1' })).headers) };

    const list = await env.call<{ sessions: SessionView[] }>('GET', '/api/auth/sessions', undefined, mine);
    expect(list.status).toBe(200);
    expect(list.body.sessions).toHaveLength(2);
    const own = list.body.sessions.find((entry) => entry.current);
    expect(own).toMatchObject({ kind: 'owner', role: 'owner', name: null, userAgent: FIREFOX, ip: '127.0.0.1' });
    const other = list.body.sessions.find((entry) => !entry.current);
    expect(other).toMatchObject({ kind: 'member', role: 'operator', name: 'Ann' });
    expect(JSON.stringify(list.body)).not.toContain(mine.cookie.split('=')[1]);

    // friends see no list
    expect((await env.call('GET', '/api/auth/sessions', undefined, ann)).status).toBe(403);
    expect((await env.call('GET', '/api/servers', undefined, ann)).status).toBe(200);
    expect((await env.call('DELETE', `/api/auth/sessions/${other?.id}`, undefined, mine)).status).toBe(204);
    expect((await env.call('GET', '/api/servers', undefined, ann)).status).toBe(401);
    expect((await env.call('DELETE', `/api/auth/sessions/${other?.id}`, undefined, mine)).body).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
    expect((await env.call('DELETE', '/api/auth/sessions/not-an-id', undefined, mine)).status).toBe(400);
    // the owner's own session lives on
    expect((await env.call('GET', '/api/servers', undefined, mine)).status).toBe(200);
  });
});
