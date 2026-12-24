import type { ModConfigFile } from '@worldfoundry/backend/contract';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Dialog } from '../../components/Dialog';
import { Button, EmptyState, ErrorNotice, LoadingBlock, Notice, Section } from '../../components/ui';
import { loadsMods } from '../../games/ui';
import { useI18n } from '../../i18n';
import { modConfigsApi } from '../../lib/endpoints';
import { formatBytes, formatDateTime } from '../../lib/format';
import { useGlide } from '../../lib/motion';
import { Link, serverPath, useLeaveGuard } from '../../lib/router';
import type { RuntimeStatus, ServerView } from '../../lib/types';
import { useQuery } from '../../lib/useQuery';
import { useResetOnChange } from '../../lib/useResetOnChange';
import { ConfigFileEditor } from './modConfig/ConfigFileEditor';
import { groupFiles } from './modConfig/document';
import { NoModsSupport, isLocked } from './modShared';

interface TabProps {
  server: ServerView;
  status: RuntimeStatus;
}

// The settings files that the mods of a server wrote, whatever the game
export function ModConfigTab({ server, status }: TabProps): ReactNode {
  const { t } = useI18n();
  if (!loadsMods(server)) {
    const m = t.terrariaMods;
    if (server.game === 'minecraft') return <NoModsSupport server={server} />;
    return (
      <Notice tone="info" title={m.vanilla} action={<Link to={serverPath(server.id, 'config')} className="link-btn text-sm">{m.settings}</Link>}>
        {m.vanillaText}
      </Notice>
    );
  }
  return <ModConfigFiles key={server.id} server={server} status={status} />;
}

function ModConfigFiles({ server, status }: TabProps): ReactNode {
  const { t } = useI18n();
  const m = t.modSettings;
  const list = useQuery((signal) => modConfigsApi.list(server.id, signal), [server.id]);
  const { reload } = list;
  // The open file. It is chosen once and not worked out again with every new list, so that a new file at the top does
  // not take the place of one with unsaved changes.
  const [path, setPath] = useState<string | null>(null);
  const [unsaved, setUnsaved] = useState(false);
  const [revision, setRevision] = useState(0);
  // what happens once the user agrees to lose the changes: another file, another page
  const [leaving, setLeaving] = useState<{ go: () => void } | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const files = list.data?.files;
  const locked = isLocked(status);

  useResetOnChange(list.data, () => {
    if (files === undefined || unsaved || files.some((file) => file.path === path)) return;
    setPath(groupFiles(files, '')[0]?.files[0]?.path ?? null);
  });
  useLeaveGuard(unsaved, (proceed) => setLeaving({ go: proceed }));

  const refresh = useCallback(() => {
    reload();
    setRevision((value) => value + 1);
  }, [reload]);
  // mods write their files while the server starts and stops
  const seen = useRef(`${status.state} ${server.installState}`);
  useEffect(() => {
    const state = `${status.state} ${server.installState}`;
    if (seen.current === state) return;
    seen.current = state;
    refresh();
  }, [status.state, server.installState, refresh]);

  if (list.data === undefined) return list.error === null ? <LoadingBlock /> : <ErrorNotice error={list.error} action={<Button size="sm" onClick={reload}>{t.common.retry}</Button>} />;
  const failed = list.error === null ? null : <ErrorNotice error={list.error} />;
  const look = (
    <Button size="sm" icon={RefreshCw} loading={list.loading} onClick={refresh}>
      {m.refresh}
    </Button>
  );
  if (path === null) {
    return (
      <div className="space-y-4">
        {failed}
        <EmptyState icon={SlidersHorizontal} title={m.empty.title} action={look}>
          <p>{m.empty.body}</p>
        </EmptyState>
      </div>
    );
  }

  const open = (next: string): void => {
    setPath(next);
    // on a phone the file is below the list
    const top = panel.current?.getBoundingClientRect().top ?? 0;
    if (top > window.innerHeight / 2) panel.current?.scrollIntoView?.({ block: 'start' });
  };
  return (
    <div className="space-y-4">
      <p className="max-w-3xl text-dim">{m.intro}</p>
      {locked ? <Notice tone="warn">{m.stopFirst}</Notice> : null}
      {failed}
      {list.data.truncated ? <Notice tone="info">{m.truncated(list.data.files.length)}</Notice> : null}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(14rem,19rem)_minmax(0,1fr)]">
        <FileList
          files={list.data.files}
          current={path}
          action={look}
          onPick={(next) => {
            if (next === path) return;
            if (unsaved) setLeaving({ go: () => open(next) });
            else open(next);
          }}
        />
        <div ref={panel} className="min-w-0 scroll-mt-4">
          <ConfigFileEditor key={path} server={server} path={path} locked={locked} revision={revision} onUnsaved={setUnsaved} onSaved={reload} />
        </div>
      </div>
      <Dialog
        open={leaving !== null}
        title={t.zomboidFiles.leave.title}
        onClose={() => setLeaving(null)}
        footer={
          <>
            <Button onClick={() => setLeaving(null)}>{t.zomboidFiles.leave.stay}</Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                setLeaving(null);
                leaving?.go();
              }}
            >
              {t.zomboidFiles.leave.discard}
            </Button>
          </>
        }
      >
        <p className="[overflow-wrap:anywhere]">{t.zomboidFiles.leave.text(list.data.files.find((file) => file.path === path)?.name ?? path)}</p>
      </Dialog>
    </div>
  );
}

interface FileListProps {
  files: readonly ModConfigFile[];
  current: string;
  action: ReactNode;
  onPick: (path: string) => void;
}

function FileList({ files, current, action, onPick }: FileListProps): ReactNode {
  const { t } = useI18n();
  const f = t.modSettings.files;
  const id = useId();
  const [search, setSearch] = useState('');
  const glide = useGlide<HTMLDivElement>();
  const groups = groupFiles(files, search);
  // two folders can hold a file of the same name (config and serverconfig of a Minecraft server)
  const names = files.map((file) => file.name);
  const repeated = new Set(names.filter((name, index) => names.indexOf(name) !== index));
  return (
    <Section title={f.title}>
      <div className="space-y-3">
        <input type="search" className="input" aria-label={f.search} placeholder={f.search} autoComplete="off" value={search} onChange={(event) => setSearch(event.target.value)} />
        {groups.length === 0 ? <p className="hint">{files.length === 0 ? f.gone : f.none}</p> : null}
        <div ref={glide} className="glide max-h-72 space-y-3 overflow-y-auto lg:max-h-[60dvh]">
          {groups.map((group, index) => (
            <div key={group.mod ?? ''}>
              <h3 id={`${id}-${index}`} className="label px-2.5 pb-1 [overflow-wrap:anywhere]">
                {group.mod ?? f.other}
              </h3>
              <ul aria-labelledby={`${id}-${index}`} className="space-y-1">
                {group.files.map((file) => (
                  <li key={file.path}>
                    <button type="button" aria-current={file.path === current ? 'true' : undefined} onClick={() => onPick(file.path)} className="nav-link block text-sm">
                      <span className="num block text-ink [overflow-wrap:anywhere]">{repeated.has(file.name) ? file.path : file.name}</span>
                      <span className="hint block">
                        {formatDateTime(file.modifiedAt)} · {formatBytes(file.sizeBytes)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
        {action}
      </div>
    </Section>
  );
}
