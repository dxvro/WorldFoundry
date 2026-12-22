import type { Db } from '../db/client.js';
import { finishNewInstallation, isNewInstallation } from '../db/migrate.js';
import { servers } from '../db/schema.js';
import type { Logger } from '../lib/logger.js';
import { SettingsStore } from '../settings/store.js';
import { SANDBOX_SETTING, type SandboxService } from './sandbox.js';

// Game servers run isolated by default, but only in a new installation: servers of an existing one may depend on links
// out of their folder. Where isolation is impossible the setting stays unset, or every server would start with a warning.
// Until it is decided the installation stays marked as new, so an interrupted start or a failed check is made up for by
// the next start, as long as there is no server that would change.
export async function settleNewInstallation(db: Db, sandbox: SandboxService, logger: Logger): Promise<void> {
  if (!(await isNewInstallation(db))) return;
  if ((await new SettingsStore(db).get(SANDBOX_SETTING)) !== null) return finishNewInstallation(db);
  if ((await db.select({ id: servers.id }).from(servers).limit(1)).length > 0) {
    logger.warn({}, 'The game servers run without isolation: it was not possible when WorldFoundry was new. It can be switched on under System > Access');
    return finishNewInstallation(db);
  }
  const status = await sandbox.enableIfAvailable();
  if (status.enabled) {
    logger.info({}, 'New installation: the game servers run isolated (System > Access)');
    return finishNewInstallation(db);
  }
  if (status.reason === 'platform') {
    logger.info({}, 'New installation: the game servers run without isolation, which this system does not have');
    return finishNewInstallation(db);
  }
  logger.warn({ reason: status.reason }, 'New installation: the game servers run without isolation, because it is not possible here (System > Access says why). The next start tries again until there is a server');
}
