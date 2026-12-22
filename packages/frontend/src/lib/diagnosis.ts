import type { DiagnosisAction, DiagnosisCause } from '@worldfoundry/backend/contract';
import { GAME_UI, tabsOf } from '../games/ui';
import type { Dictionary } from '../i18n';
import { contentNames } from '../pages/server/contentNames';
import { serverPath, type ServerTab } from './router';
import type { RuntimeStatus, ServerView } from './types';

// The parts of the settings page a solution can lead to
export type SettingsPartName = 'port' | 'memory' | 'java' | 'eula' | 'limits' | 'version';

export interface Viewer {
  isOwner: boolean;
  // the servers the account may see; null: all
  servers: string[] | null;
}

export interface Solution {
  to: string;
  label: string;
}

// crashed, or not online again since the last crash (after a restart of WorldFoundry)
export const hasProblem = (status: RuntimeStatus): boolean => status.state === 'crashed' || (status.state === 'offline' && status.diagnosis != null);

// a newer WorldFoundry can know causes that this page does not
export const knownCauses = (status: RuntimeStatus, t: Dictionary): DiagnosisCause[] => (status.diagnosis?.causes ?? []).filter((cause) => Object.hasOwn(t.diagnosis.causes, cause.code));

export function headlineOf(cause: DiagnosisCause, t: Dictionary): string {
  const headline = t.diagnosis.causes[cause.code].headline(cause.params);
  return cause.confidence === 'sure' ? headline : t.diagnosis.headlineLikely(headline);
}

export const whyOf = (cause: DiagnosisCause, server: ServerView, t: Dictionary): string =>
  cause.code === 'program-missing' && server.game === 'minecraft' ? t.diagnosis.programMissingMinecraft : t.diagnosis.causes[cause.code].why(cause.params);

const MODS_TABS: readonly ServerTab[] = ['mods', 'workshop', 'ficsit', 'thunderstore'];

// Where the solution is. 'forbidden': the viewer may not change it; null: this game has no such place
export function solutionOf(action: DiagnosisAction, cause: Pick<DiagnosisCause, 'params'>, server: ServerView, viewer: Viewer, t: Dictionary): Solution | 'forbidden' | null {
  const a = t.diagnosis.actions;
  const settings = (part: SettingsPartName, label: string): Solution => ({ to: `${serverPath(server.id, 'config')}?section=${part}`, label });
  const tab = (name: ServerTab, label: string): Solution | null => (GAME_UI[server.game].tabs[name] === undefined ? null : { to: serverPath(server.id, name), label });
  const minecraft = server.game === 'minecraft';
  switch (action.code) {
    case 'open-memory':
      return minecraft || server.game === 'zomboid' ? settings('memory', a.memory) : null;
    case 'open-limits':
      return viewer.isOwner ? settings('limits', a.limits) : 'forbidden';
    case 'open-java':
      if (!minecraft) return null;
      return viewer.isOwner ? settings('java', a.java) : 'forbidden';
    case 'accept-eula':
      return minecraft ? settings('eula', a.eula) : null;
    case 'change-port':
      if (minecraft) return settings('port', a.port);
      // the ports of the other games are fixed when the server is made
      return server.game === 'zomboid' ? tab('files', a.portFile) : null;
    case 'open-properties':
      return tab('world', a.properties);
    case 'open-mods': {
      const name = tabsOf(server.game).find((entry) => MODS_TABS.includes(entry));
      if (name === undefined || (minecraft && server.loader === 'vanilla')) return null;
      // the list shows names, a log often only the id
      const wanted = [cause.params['mod'], action.target].filter((entry) => entry != null).map((entry) => `mod=${encodeURIComponent(entry)}`);
      return { to: `${serverPath(server.id, name)}${wanted.length === 0 ? '' : `?${wanted.join('&')}`}`, label: a.mods(contentNames(server).plural) };
    }
    case 'open-storage':
      // the page about the whole disk is not for accounts limited to some servers; old backups are what they can delete
      return viewer.isOwner || viewer.servers === null ? { to: '/usage', label: a.storage } : tab('backups', a.backups);
    case 'change-version':
      return settings('version', minecraft ? a.version : a.update);
    case 'repair-program':
      // the version settings of Minecraft cannot install the current version again: whyOf says what helps
      return minecraft ? null : settings('version', a.update);
    case 'restore-backup':
      return tab('backups', a.backups);
    case 'open-console':
    case 'open-crash-report':
      return null;
    default:
      return null;
  }
}
