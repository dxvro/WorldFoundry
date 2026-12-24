import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { SatisfactoryAccess, SatisfactoryClaimResult } from '../../contract.js';
import type { Db } from '../../db/client.js';
import { servers, type Server } from '../../db/schema.js';
import type { EventBus } from '../../events/bus.js';
import { AppError } from '../../http/errors.js';
import type { KeyedLock } from '../../lib/keyed-lock.js';
import type { ProcessManager } from '../../process/manager.js';
import { parseSatisfactorySettings, SatisfactoryPasswordSchema } from './adapter.js';
import { claimServer, passwordlessLogin, passwordLogin, SatisfactoryNoAnswer, SatisfactoryRefused, setClientPassword, type SatisfactoryClients } from './api.js';

export const SatisfactoryClaimSchema = z.object({ adminPassword: SatisfactoryPasswordSchema.min(8), password: SatisfactoryPasswordSchema.optional() }).strict();
// null removes the player password
export const SatisfactoryPasswordChangeSchema = z.object({ adminPassword: SatisfactoryPasswordSchema, password: SatisfactoryPasswordSchema.nullable() }).strict();
export const SatisfactoryPasswordCheckSchema = z.object({ password: SatisfactoryPasswordSchema }).strict();

const CHANGE_TIMEOUT_MS = 10_000;

const notClaimed = (): AppError => new AppError(409, 'SATISFACTORY_NOT_CLAIMED', 'The server is not claimed yet.');
const alreadyClaimed = (): AppError => new AppError(409, 'SATISFACTORY_ALREADY_CLAIMED', 'The server has been claimed already.');
const sameAsAdmin = (): AppError => new AppError(409, 'SATISFACTORY_PASSWORD_IN_USE', 'This password is the admin password of the server. Please choose another one for the players.');

// What the game says stays here: only its known error codes are told apart, and none of its texts is passed on
function toAppError(error: unknown): unknown {
  if (error instanceof SatisfactoryNoAnswer) {
    return new AppError(504, 'SATISFACTORY_NO_ANSWER', 'The game did not answer in time or gave an unexpected answer. A change may have been made anyway.');
  }
  if (!(error instanceof SatisfactoryRefused)) return error;
  if (error.code === 'password_in_use') return sameAsAdmin();
  if (error.code === 'server_not_claimed') return notClaimed();
  if (error.code === 'server_claimed') return alreadyClaimed();
  return new AppError(502, 'SATISFACTORY_REFUSED', 'The game refused the request.');
}

export interface SatisfactoryAccessOptions {
  db: Db;
  lock: KeyedLock;
  bus: EventBus;
  manager: Pick<ProcessManager, 'status' | 'updateGameSettings'>;
  clients: SatisfactoryClients;
  timeoutMs?: number;
}

// Claiming a server and its player password, through the API of the running game. The admin password is only passed on
// to the game and never kept.
export class SatisfactoryAccessService {
  private readonly timeoutMs: number;

  constructor(private readonly options: SatisfactoryAccessOptions) {
    this.timeoutMs = options.timeoutMs ?? CHANGE_TIMEOUT_MS;
  }

  private async server(serverId: string): Promise<Server> {
    const row = (await this.options.db.select().from(servers).where(eq(servers.id, serverId)))[0];
    if (row === undefined) throw new AppError(404, 'SERVER_NOT_FOUND', 'The server was not found.');
    if (row.game !== 'satisfactory') throw new AppError(409, 'GAME_FEATURE_UNSUPPORTED', 'Only Satisfactory servers are claimed and take a player password this way.', undefined, { game: row.game });
    return row;
  }

  private isOnline(serverId: string): boolean {
    return this.options.manager.status(serverId).state === 'online';
  }

  async view(serverId: string): Promise<SatisfactoryAccess> {
    const server = await this.server(serverId);
    if (!this.isOnline(serverId)) return { online: false, claimed: null, hasPassword: null, passwordKnown: null };
    try {
      if ((await passwordlessLogin(server.port, 'InitialAdmin', this.timeoutMs)) !== null) return { online: true, claimed: false, hasPassword: false, passwordKnown: null };
      if ((await passwordlessLogin(server.port, 'Client', this.timeoutMs)) !== null) return { online: true, claimed: true, hasPassword: false, passwordKnown: null };
      const { password } = parseSatisfactorySettings(server);
      const passwordKnown = password !== undefined && (await this.options.clients.signIn(serverId, server.port, password)) !== null;
      return { online: true, claimed: true, hasPassword: true, passwordKnown };
    } catch (error) {
      // unlike a change without an answer, nothing can have happened
      if (error instanceof SatisfactoryNoAnswer) throw new AppError(504, 'SATISFACTORY_STATE_UNKNOWN', 'The game did not answer, so its state is not known. Please try again in a moment.');
      throw toAppError(error);
    }
  }

  async claim(serverId: string, input: z.infer<typeof SatisfactoryClaimSchema>): Promise<SatisfactoryClaimResult> {
    const { adminPassword, password } = input;
    if (password === adminPassword) throw sameAsAdmin();
    return this.change(serverId, async (server) => {
      const initial = await passwordlessLogin(server.port, 'InitialAdmin', this.timeoutMs);
      if (initial === null) throw alreadyClaimed();
      const token = await claimServer(server.port, initial, server.name, adminPassword, this.timeoutMs);
      if (password === undefined) {
        // one from before, for example of a server that was reset in the game
        if (parseSatisfactorySettings(server).password !== undefined) await this.store(server, null);
        return { access: { online: true, claimed: true, hasPassword: false, passwordKnown: null }, passwordError: null };
      }
      // from here on the server is claimed, whatever happens to the player password
      try {
        if (token === null) throw new SatisfactoryNoAnswer();
        await setClientPassword(server.port, token, password, this.timeoutMs);
      } catch (cause) {
        const error = toAppError(cause);
        if (!(error instanceof AppError)) throw error;
        return { access: { online: true, claimed: true, hasPassword: null, passwordKnown: null }, passwordError: { code: error.code, message: error.message } };
      }
      await this.store(server, password);
      return { access: { online: true, claimed: true, hasPassword: true, passwordKnown: true }, passwordError: null };
    });
  }

  async setPassword(serverId: string, input: z.infer<typeof SatisfactoryPasswordChangeSchema>): Promise<SatisfactoryAccess> {
    const { adminPassword, password } = input;
    if (password === adminPassword) throw sameAsAdmin();
    return this.change(serverId, async (server) => {
      const token = await passwordLogin(server.port, 'Administrator', adminPassword, this.timeoutMs);
      if (token === null) throw await this.refusal(server.port, new AppError(422, 'SATISFACTORY_ADMIN_PASSWORD_WRONG', 'The admin password is wrong.'));
      await setClientPassword(server.port, token, password ?? '', this.timeoutMs);
      await this.store(server, password);
      return { online: true, claimed: true, hasPassword: password !== null, passwordKnown: password === null ? null : true };
    });
  }

  // Takes over a player password that was set in the game
  async checkPassword(serverId: string, { password }: z.infer<typeof SatisfactoryPasswordCheckSchema>): Promise<SatisfactoryAccess> {
    return this.change(serverId, async (server) => {
      // the admin password signs in as a player as well, but must not be stored
      if ((await passwordLogin(server.port, 'Administrator', password, this.timeoutMs)) !== null) throw sameAsAdmin();
      if ((await passwordLogin(server.port, 'Client', password, this.timeoutMs)) === null) {
        throw await this.refusal(server.port, new AppError(422, 'SATISFACTORY_PASSWORD_WRONG', 'This is not the player password set in the game.'));
      }
      await this.store(server, password);
      return { online: true, claimed: true, hasPassword: true, passwordKnown: true };
    });
  }

  // the reason why a password was refused
  private async refusal(port: number, wrong: AppError): Promise<AppError> {
    return (await passwordlessLogin(port, 'InitialAdmin', this.timeoutMs)) === null ? wrong : notClaimed();
  }

  // one change per server at a time
  private async change<T>(serverId: string, task: (server: Server) => Promise<T>): Promise<T> {
    await this.server(serverId);
    this.assertOnline(serverId);
    this.options.lock.assertFree(serverId);
    return this.options.lock.run(serverId, async () => {
      const server = await this.server(serverId);
      this.assertOnline(serverId);
      // damaged settings could not take the password later, when the game has accepted it
      parseSatisfactorySettings(server);
      try {
        return await task(server);
      } catch (error) {
        throw toAppError(error);
      }
    });
  }

  private assertOnline(serverId: string): void {
    if (!this.isOnline(serverId)) throw new AppError(409, 'SATISFACTORY_NOT_ONLINE', 'The server must be online for this.');
  }

  private async store(server: Server, password: string | null): Promise<void> {
    const { password: _old, ...rest } = parseSatisfactorySettings(server);
    const gameSettings = JSON.stringify(password === null ? rest : { ...rest, password });
    await this.options.db.transaction((tx) => tx.update(servers).set({ gameSettings, updatedAt: new Date() }).where(eq(servers.id, server.id)));
    this.options.clients.forget(server.id);
    this.options.manager.updateGameSettings(server.id, gameSettings);
    this.options.bus.emit({ type: 'server.changed', serverId: server.id, reason: 'updated' });
  }
}
