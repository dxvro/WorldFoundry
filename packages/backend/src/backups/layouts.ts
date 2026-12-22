import type { Server } from '../db/schema.js';
import type { BackupPaths } from './paths.js';
import { assertLayoutInside, minecraftLayout, type BackupLayout } from './world.js';

// the folders a backup of a server holds, per game
export type LayoutSource = (server: Server, serverDir: string) => Promise<BackupLayout>;

export class BackupLayouts {
  constructor(
    private readonly paths: BackupPaths,
    private readonly source: LayoutSource = (_server, serverDir) => minecraftLayout(serverDir),
  ) {}

  // what a backup of the server holds, without a look at the files
  async describe(server: Server): Promise<BackupLayout> {
    const dir = this.paths.serverDir(server.id);
    const layout = await this.source(server, dir);
    return { ...layout, linkRoot: layout.linkRoot ?? dir };
  }

  // the same for reading or replacing these files: refused when the folder leads out of the server
  async checked(server: Server): Promise<BackupLayout> {
    const layout = await this.describe(server);
    await assertLayoutInside(layout, this.paths.serverDir(server.id));
    return layout;
  }
}
