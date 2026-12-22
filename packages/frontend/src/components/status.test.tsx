import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { InstallState, ServerState } from '../lib/types';
import { StatusChip, StatusLed, displayState } from './status';

const installed = { installState: 'installed' as const };
const lookOf = (state: ServerState) => displayState(installed, { state }).look;
const installLook = (installState: InstallState) => displayState({ installState }, { state: 'offline' }).look;

describe('the look of a server state', () => {
  it('keeps the green light of a running server to itself', () => {
    const online = lookOf('online');
    expect(online).toMatchObject({ chip: 'chip-ok', led: 'led-run', shape: 'online' });
    const others = [...(['offline', 'preparing', 'starting', 'stopping', 'crashed'] as const).map(lookOf), ...(['pending', 'installing', 'failed'] as const).map(installLook)];
    for (const look of others) {
      // text-accent is the same tone as text-ok
      expect(['led-run', 'text-ok', 'text-accent']).not.toContain(look.led);
      expect(['chip-ok', 'chip-accent']).not.toContain(look.chip);
      expect(look.shape).not.toBe(online.shape);
    }
  });

  it('gives waiting for an installation its own colour and shape', () => {
    expect(installLook('pending')).toMatchObject({ chip: 'chip-info', led: 'text-info', shape: 'arrow' });
    expect(installLook('installing').shape).toBe('arrow');
    expect(installLook('failed').shape).toBe('diamond');
  });

  it('tells states of a different colour apart by the shape too', () => {
    const colours = new Map<string, Set<string>>();
    const looks = [...(['offline', 'preparing', 'starting', 'online', 'stopping', 'crashed'] as const).map(lookOf), ...(['pending', 'installing', 'failed'] as const).map(installLook)];
    for (const look of looks) colours.set(look.shape, (colours.get(look.shape) ?? new Set()).add(look.led));
    expect(Object.fromEntries([...colours].map(([shape, leds]) => [shape, [...leds]]))).toEqual({
      ring: ['text-idle'],
      half: ['led-boot'],
      online: ['led-run'],
      diamond: ['text-bad'],
      // one installation, waiting and under way: the words beside it tell them apart
      arrow: ['text-info', 'led-boot'],
    });
  });

  it('draws the shape in the chip and in the dot of the sidebar', () => {
    const { container } = render(
      <>
        <StatusChip server={{ installState: 'pending' }} status={{ state: 'offline' }} />
        <StatusLed server={installed} status={{ state: 'crashed' }} />
      </>,
    );
    expect(screen.getByText('Waiting for installation')).toHaveClass('chip-info');
    expect([...container.querySelectorAll('.led')].map((led) => led.getAttribute('data-shape'))).toEqual(['arrow', 'diamond']);
  });
});
