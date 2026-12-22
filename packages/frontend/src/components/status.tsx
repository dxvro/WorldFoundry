import type { ReactNode } from 'react';
import { getCurrentDictionary } from '../i18n/current';
import type { InstallState, Loader, RuntimeStatus, ServerState, ServerView } from '../lib/types';
import { useI18n } from '../i18n';
import { cx } from './ui';

export const LOADER_LABEL: Record<Loader, string> = {
  vanilla: 'Vanilla',
  fabric: 'Fabric',
  neoforge: 'NeoForge',
  forge: 'Forge',
  paper: 'Paper',
};

// Labels follow the active language; read at call time, so call these from components that use useI18n().
export const stateLabel = (state: ServerState): string => getCurrentDictionary().common.serverState[state];
export const installLabel = (state: InstallState): string => getCurrentDictionary().common.installState[state];

// Each state has a colour and a shape, so that the dot in the sidebar can be told apart without seeing the colour.
type Shape = 'online' | 'half' | 'arrow' | 'ring' | 'diamond';
type Look = { chip: string; led: string; shape: Shape; pulse: boolean };

const STATE_LOOK: Record<ServerState, Look> = {
  offline: { chip: '', led: 'text-idle', shape: 'ring', pulse: false },
  preparing: { chip: 'chip-info', led: 'text-info', shape: 'arrow', pulse: true },
  starting: { chip: 'chip-warn', led: 'text-warn', shape: 'half', pulse: true },
  online: { chip: 'chip-ok', led: 'text-ok', shape: 'online', pulse: false },
  stopping: { chip: 'chip-busy', led: 'text-busy', shape: 'half', pulse: true },
  crashed: { chip: 'chip-bad', led: 'text-bad', shape: 'diamond', pulse: false },
};

const INSTALL_LOOK: Record<Exclude<InstallState, 'installed'>, Look> = {
  pending: { chip: 'chip-info', led: 'text-info', shape: 'arrow', pulse: true },
  installing: { chip: 'chip-info', led: 'text-info', shape: 'arrow', pulse: true },
  failed: { chip: 'chip-bad', led: 'text-bad', shape: 'diamond', pulse: false },
};

// Install problems take precedence over the runtime state: a server that is not installed cannot be anything else.
export function displayState(server: Pick<ServerView, 'installState'>, status: Pick<RuntimeStatus, 'state'>): { label: string; look: Look } {
  if (server.installState !== 'installed') return { label: installLabel(server.installState), look: INSTALL_LOOK[server.installState] };
  return { label: stateLabel(status.state), look: STATE_LOOK[status.state] };
}

const Led = ({ look }: { look: Look }): ReactNode => <span aria-hidden data-shape={look.shape} className={cx('led', look.led, look.pulse && 'led-pulse')} />;

export function StatusChip({ server, status }: { server: Pick<ServerView, 'installState'>; status: Pick<RuntimeStatus, 'state'> }): ReactNode {
  useI18n();
  const { label, look } = displayState(server, status);
  return (
    <span className={cx('chip', look.chip)}>
      <Led look={look} />
      {label}
    </span>
  );
}

export function StatusLed({ server, status }: { server: Pick<ServerView, 'installState'>; status: Pick<RuntimeStatus, 'state'> }): ReactNode {
  const { look } = displayState(server, status);
  return <Led look={look} />;
}

const SEGMENTS = 12;

// Twelve-segment bar; the colour steps with the load so a hot server stands out in a long list.
export function Meter({ value, label, valueText }: { value: number | null; label: string; valueText: string }): ReactNode {
  const ratio = value === null ? 0 : Math.min(1, Math.max(0, value));
  const lit = Math.round(ratio * SEGMENTS);
  const color = ratio >= 0.9 ? 'var(--color-bad)' : ratio >= 0.7 ? 'var(--color-warn)' : 'var(--color-accent)';
  return (
    <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(ratio * 100)} aria-valuetext={valueText} className="seg-meter">
      {Array.from({ length: SEGMENTS }, (_, index) => (
        <i key={index} data-on={index < lit} style={{ '--seg': color } as React.CSSProperties} />
      ))}
    </div>
  );
}
