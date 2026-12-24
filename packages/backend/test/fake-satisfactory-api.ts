import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import { freePort } from './server-env.js';

// ---- a self-signed certificate, made for each run: no private key in the repository and no openssl needed ----

const der = (tag: number, ...parts: Buffer[]): Buffer => {
  const body = Buffer.concat(parts);
  const size = body.length < 128 ? Buffer.from([body.length]) : Buffer.from([0x82, body.length >> 8, body.length & 0xff]);
  return Buffer.concat([Buffer.from([tag]), size, body]);
};

function selfSigned(): { key: string | Buffer; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  // ecdsa-with-SHA256; CN=localhost
  const algorithm = der(0x30, der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
  const name = der(0x30, der(0x31, der(0x30, der(0x06, Buffer.from('550403', 'hex')), der(0x0c, Buffer.from('localhost')))));
  const validity = der(0x30, der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('490101000000Z')));
  const info = der(0x30, der(0x02, Buffer.from([1])), algorithm, name, validity, name, publicKey.export({ type: 'spki', format: 'der' }));
  const cert = der(0x30, info, algorithm, der(0x03, Buffer.from([0]), sign('sha256', info, privateKey)));
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: `-----BEGIN CERTIFICATE-----\n${cert.toString('base64')}\n-----END CERTIFICATE-----\n` };
}

type Level = 'InitialAdmin' | 'Administrator' | 'Client';
type Trouble = 'garbage' | 'hang' | 'drip' | 'huge' | 'unauthorized' | 'odd-error';

// Stand-in for the HTTPS API of the dedicated server
export class FakeSatisfactoryApi {
  serverName: string | null = null;
  adminPassword: string | null = null;
  clientPassword = '';
  players = 2;
  // what a right player password gets that asks for the rights of an admin
  playerAsAdmin: 'wrong_password' | 'insufficient_scope' | 401 | 403 = 'wrong_password';
  // functions that misbehave
  readonly trouble = new Map<string, Trouble>();
  readonly calls: Array<{ fn: string; data: Record<string, unknown> }> = [];
  private readonly tokens = new Map<string, Level>();
  private readonly timers = new Set<NodeJS.Timeout>();

  private constructor(
    readonly port: number,
    private readonly server: https.Server,
  ) {}

  static async start(): Promise<FakeSatisfactoryApi> {
    const port = await freePort();
    const server = https.createServer(selfSigned());
    const fake = new FakeSatisfactoryApi(port, server);
    server.on('request', (request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => fake.answer(request, response, Buffer.concat(chunks).toString('utf8')));
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    return fake;
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearInterval(timer);
    this.server.closeAllConnections();
    await new Promise((resolve) => this.server.close(resolve));
  }

  countOf(fn: string): number {
    return this.calls.filter((call) => call.fn === fn).length;
  }

  private token(level: Level): { authenticationToken: string } {
    const token = `${Buffer.from(JSON.stringify({ pl: level })).toString('base64')}.${createHash('sha256').update(randomBytes(16)).digest('hex')}`;
    this.tokens.set(token, level);
    return { authenticationToken: token };
  }

  private answer(request: IncomingMessage, response: ServerResponse, body: string): void {
    const { function: fn, data = {} } = JSON.parse(body) as { function: string; data?: Record<string, unknown> };
    this.calls.push({ fn, data });
    const send = (status: number, value?: unknown): void => void response.writeHead(status, { 'Content-Type': 'application/json' }).end(value === undefined ? undefined : JSON.stringify(value));
    const refuse = (errorCode: string, status = 400): void => send(status, { errorCode, errorMessage: `<b>${errorCode}</b> text of the game` });
    switch (this.trouble.get(fn)) {
      case 'hang':
        return;
      case 'drip':
        response.writeHead(200);
        this.timers.add(setInterval(() => response.write(' '), 20));
        return;
      case 'garbage':
        return void response.writeHead(200).end('<html>text of the game</html>');
      case 'huge':
        return void response.writeHead(200).end(JSON.stringify({ data: { filler: 'x'.repeat(2_000_000) } }));
      case 'unauthorized':
        return void response.writeHead(401).end();
      case 'odd-error':
        return refuse('something_new');
      case undefined:
    }
    const level = this.tokens.get(/^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? '');
    if (fn === 'HealthCheck') return send(200, { data: { health: 'healthy', serverCustomData: '' } });
    if (fn === 'PasswordlessLogin') {
      const wanted = data['MinimumPrivilegeLevel'];
      const possible = wanted === 'InitialAdmin' ? this.adminPassword === null : wanted === 'Client' && (this.adminPassword === null || this.clientPassword === '');
      return possible ? send(200, { data: this.token(wanted as Level) }) : refuse('passwordless_login_not_possible');
    }
    if (fn === 'PasswordLogin') {
      const password = data['Password'];
      if (this.adminPassword !== null && password === this.adminPassword) return send(200, { data: this.token('Administrator') });
      if (data['MinimumPrivilegeLevel'] === 'Client' && this.clientPassword !== '' && password === this.clientPassword) return send(200, { data: this.token('Client') });
      const isPlayer = this.clientPassword !== '' && password === this.clientPassword;
      if (isPlayer && typeof this.playerAsAdmin === 'number') return void response.writeHead(this.playerAsAdmin).end();
      return refuse(isPlayer ? (this.playerAsAdmin as string) : 'wrong_password');
    }
    if (level === undefined) return void response.writeHead(401).end();
    if (fn === 'QueryServerState') return send(200, { data: { serverGameState: { numConnectedPlayers: this.players } } });
    if (fn === 'ClaimServer') {
      if (this.adminPassword !== null) return refuse('server_claimed');
      if (level !== 'InitialAdmin') return void response.writeHead(403).end();
      this.serverName = String(data['ServerName']);
      this.adminPassword = String(data['AdminPassword']);
      return send(200, { data: this.token('Administrator') });
    }
    if (fn === 'SetClientPassword') {
      if (level !== 'Administrator') return void response.writeHead(403).end();
      if (this.adminPassword === null) return refuse('server_not_claimed');
      if (data['Password'] === this.adminPassword) return refuse('password_in_use');
      this.clientPassword = String(data['Password']);
      for (const [token, held] of this.tokens) if (held === 'Client') this.tokens.delete(token);
      return send(204);
    }
    return refuse('unknown_function', 404);
  }
}
