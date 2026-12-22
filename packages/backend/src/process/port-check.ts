import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { servers } from '../db/schema.js';
import { AppError } from '../http/errors.js';
import type { Instance } from './instance.js';
import type { PortProbe } from './ports.js';

// Refuses a start on a port that another server holds or is about to take, or that the system does not give
export async function assertPortFree(serverId: string, port: number, instances: ReadonlyMap<string, Instance>, db: Db, probe: PortProbe): Promise<void> {
  for (const [otherId, other] of instances) {
    const holdsPort = other.active ? other.status.port === port : other.reservedPort === port;
    if (otherId === serverId || !holdsPort) continue;
    const row = (await db.select({ name: servers.name }).from(servers).where(eq(servers.id, otherId)))[0];
    const name = row?.name ?? otherId;
    throw new AppError(
      409,
      'PORT_IN_USE',
      `Port ${port} is already used by the running server "${name}". Please set a different port in the server properties.`,
      { port, serverId: otherId, serverName: name },
    );
  }
  const state = await probe(port);
  if (state === 'in-use') {
    throw new AppError(
      409,
      'PORT_IN_USE',
      `Port ${port} is already in use by another program. Please quit the program or set a different port in the server properties.`,
      { port },
      { port },
    );
  }
  if (state === 'denied') {
    throw new AppError(409, 'PORT_IN_USE', `Listening on port ${port} is not allowed (missing permission). Please choose a different port.`, { port }, { port, reason: 'denied' });
  }
}
