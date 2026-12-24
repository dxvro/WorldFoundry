import https from 'node:https';

// The HTTPS API of the dedicated server. Its certificate is self-signed, and a request only ever goes to this computer.

const MAX_ANSWER_BYTES = 100_000;
export const POLL_TIMEOUT_MS = 3000;

// The game answered with an error. `code` is only for comparisons: it comes from the game and is never passed on.
export class SatisfactoryRefused extends Error {
  constructor(readonly code: string) {
    super('The game refused the request.');
    this.name = 'SatisfactoryRefused';
  }
}

// No answer in time, or one that is none
export class SatisfactoryNoAnswer extends Error {
  constructor() {
    super('The game did not answer.');
    this.name = 'SatisfactoryNoAnswer';
  }
}

interface Answer {
  status: number;
  text: string;
}

function post(port: number, body: string, token: string | null, timeoutMs: number): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string | number> = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
    if (token !== null) headers['Authorization'] = `Bearer ${token}`;
    const fail = (): void => reject(new SatisfactoryNoAnswer());
    const request = https.request(
      // a connection of its own: the game may close an idle one just as the next request uses it. The signal limits the
      // whole request, not only the silence between two parts of the answer.
      { host: '127.0.0.1', port, path: '/api/v1', method: 'POST', rejectUnauthorized: false, agent: false, signal: AbortSignal.timeout(timeoutMs), headers },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('error', fail);
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_ANSWER_BYTES) request.destroy(new SatisfactoryNoAnswer());
          else chunks.push(chunk);
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    request.on('error', fail);
    request.end(body);
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

// One function of the API; answers its `data`, which is empty for functions without a result
async function call(port: number, fn: string, data: Record<string, unknown> | null, token: string | null, timeoutMs: number): Promise<Record<string, unknown>> {
  const { status, text } = await post(port, JSON.stringify(data === null ? { function: fn } : { function: fn, data }), token, timeoutMs);
  let parsed: unknown = null;
  try {
    if (text !== '') parsed = JSON.parse(text);
  } catch {
    // an answer without JSON still counts by its status
    if (status < 400) throw new SatisfactoryNoAnswer();
  }
  if (isRecord(parsed) && typeof parsed['errorCode'] === 'string') throw new SatisfactoryRefused(parsed['errorCode']);
  if (status === 401 || status === 403) throw new SatisfactoryRefused('not_allowed');
  if (status < 200 || status >= 300 || (parsed !== null && !isRecord(parsed))) throw new SatisfactoryNoAnswer();
  const result = parsed?.['data'];
  return isRecord(result) ? result : {};
}

function tokenOf(data: Record<string, unknown>): string {
  const token = data['authenticationToken'] ?? data['AuthenticationToken'];
  // it becomes a header
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)) throw new SatisfactoryNoAnswer();
  return token;
}

// HealthCheck needs no login and answers once the game is up
export async function healthCheck(port: number, timeoutMs = POLL_TIMEOUT_MS): Promise<boolean> {
  try {
    const { status, text } = await post(port, JSON.stringify({ function: 'HealthCheck', data: { clientCustomData: '' } }), null, timeoutMs);
    const parsed = JSON.parse(text) as { data?: { health?: unknown } } | null;
    return status === 200 && typeof parsed?.data?.health === 'string';
  } catch {
    return false;
  }
}

// null: a password is needed. 'InitialAdmin' works only while the server is not claimed, 'Client' while no player
// password is set.
export async function passwordlessLogin(port: number, level: 'InitialAdmin' | 'Client', timeoutMs = POLL_TIMEOUT_MS): Promise<string | null> {
  try {
    return tokenOf(await call(port, 'PasswordlessLogin', { MinimumPrivilegeLevel: level }, null, timeoutMs));
  } catch (error) {
    if (error instanceof SatisfactoryRefused && error.code === 'passwordless_login_not_possible') return null;
    throw error;
  }
}

// a right password without the rights that were asked for
const LACKS_RIGHTS: ReadonlySet<string> = new Set(['not_allowed', 'insufficient_scope']);

// null: the password is wrong, or for 'Administrator' not the one of the admin. The admin password passes as 'Client' too.
export async function passwordLogin(port: number, level: 'Administrator' | 'Client', password: string, timeoutMs = POLL_TIMEOUT_MS): Promise<string | null> {
  try {
    return tokenOf(await call(port, 'PasswordLogin', { MinimumPrivilegeLevel: level, Password: password }, null, timeoutMs));
  } catch (error) {
    if (error instanceof SatisfactoryRefused && (error.code === 'wrong_password' || (level === 'Administrator' && LACKS_RIGHTS.has(error.code)))) return null;
    throw error;
  }
}

// Answers the token of the new admin; null when the server is claimed but the token cannot be read
export async function claimServer(port: number, token: string, name: string, adminPassword: string, timeoutMs = POLL_TIMEOUT_MS): Promise<string | null> {
  const data = await call(port, 'ClaimServer', { ServerName: name, AdminPassword: adminPassword }, token, timeoutMs);
  try {
    return tokenOf(data);
  } catch {
    return null;
  }
}

// '' removes the password. The game ends the tokens of all clients.
export async function setClientPassword(port: number, token: string, password: string, timeoutMs = POLL_TIMEOUT_MS): Promise<void> {
  await call(port, 'SetClientPassword', { Password: password }, token, timeoutMs);
}

async function connectedPlayers(port: number, token: string): Promise<number | null> {
  const state = (await call(port, 'QueryServerState', null, token, POLL_TIMEOUT_MS))['serverGameState'];
  const count = isRecord(state) ? state['numConnectedPlayers'] : undefined;
  return typeof count === 'number' ? count : null;
}

// how long a password the game refused is not tried again
const REFUSED_MS = 5 * 60_000;

// Signs in as a player, with the stored password where the server has one
export class SatisfactoryClients {
  private readonly refused = new Map<string, { password: string; until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  // null: the password is wrong
  async signIn(serverId: string, port: number, password: string): Promise<string | null> {
    const last = this.refused.get(serverId);
    if (last !== undefined && last.password === password && last.until > this.now()) return null;
    const token = await passwordLogin(port, 'Client', password);
    if (token === null) this.refused.set(serverId, { password, until: this.now() + REFUSED_MS });
    else this.refused.delete(serverId);
    return token;
  }

  // the server starts again, or the game took over a password: what was refused before may be right now
  forget(serverId: string): void {
    this.refused.delete(serverId);
  }

  // null while the server has a password WorldFoundry does not know
  async playerCount(serverId: string, port: number, password: string | undefined): Promise<number | null> {
    const token = (await passwordlessLogin(port, 'Client')) ?? (password === undefined ? null : await this.signIn(serverId, port, password));
    return token === null ? null : connectedPlayers(port, token);
  }
}
