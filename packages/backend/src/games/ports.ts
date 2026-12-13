import type { Server } from '../db/schema.js';

// the keys of the game settings that hold a port besides the game port of the row
const PORT_KEYS = ['udpPort', 'reliablePort', 'peerPort', 'queryPort', 'rconPort', 'restPort', 'telnetPort', 'extraPorts'] as const;

// Every port a server holds: the game port of the row and the second port some games need
// (Project Zomboid: UDPPort, Satisfactory: ReliablePort, ARK: peer, query and RCON port). Used so a new server never takes a port of another one.
export function portsOf(server: Pick<Server, 'port' | 'gameSettings'>): number[] {
  const ports = [server.port];
  try {
    const settings = JSON.parse(server.gameSettings) as Record<string, unknown>;
    for (const key of PORT_KEYS) {
      const value = settings[key];
      if (typeof value === 'number' && Number.isInteger(value)) ports.push(value);
      // several ports in a row (7 Days to Die: the game port and the two after it)
      if (Array.isArray(value)) for (const entry of value) if (typeof entry === 'number' && Number.isInteger(entry)) ports.push(entry);
    }
  } catch {
    // a damaged value is reported where the settings are read
  }
  return ports;
}

export const takenPorts = (others: readonly Pick<Server, 'id' | 'port' | 'gameSettings'>[], except?: string): Set<number> =>
  new Set(others.filter((other) => other.id !== except).flatMap((other) => portsOf(other)));

export const MINECRAFT_PORT_START = 25565;

export function nextMinecraftPort(others: readonly Pick<Server, 'id' | 'port' | 'gameSettings'>[]): number {
  const taken = takenPorts(others);
  let port = MINECRAFT_PORT_START;
  while (taken.has(port)) port++;
  return port;
}

// The settings of a copied server: everything of `source`, but the ports of `fresh` (the row a new server would get)
export function withPortsOf(source: string, fresh: string): string {
  const settings = JSON.parse(source) as Record<string, unknown>;
  const ports = JSON.parse(fresh) as Record<string, unknown>;
  for (const key of PORT_KEYS) if (ports[key] !== undefined) settings[key] = ports[key];
  return JSON.stringify(settings);
}
