import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { childEnv } from './child-env.js';

export type ServerProcess = ChildProcessWithoutNullStreams;

export interface SpawnRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  // extra variables on top of the environment of WorldFoundry
  env?: Record<string, string>;
}

export interface ProcessSpawner {
  spawn(request: SpawnRequest): ServerProcess;
  // kills the process and everything it started
  killTree(child: ServerProcess): Promise<void>;
}

export function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15_000, env: childEnv() }, () => resolve());
  });
}

export const realSpawner: ProcessSpawner = {
  spawn: ({ command, args, cwd, env }) =>
    spawn(command, [...args], { cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: childEnv(env) }),
  async killTree(child) {
    if (child.pid === undefined || child.exitCode !== null) return;
    if (process.platform === 'win32') await killWindowsTree(child.pid);
    if (child.exitCode === null) child.kill('SIGKILL');
  },
};
