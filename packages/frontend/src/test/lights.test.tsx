import { render } from '@testing-library/react';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { StatusChip, StatusLed, expectedState } from '../components/status';
import type { InstallState, ServerState } from '../lib/types';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = readFileSync(path.join(SRC, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const light = css.slice(css.indexOf(":root[data-theme='light'] {"));
const token = (text: string, name: string): string => new RegExp(`${name}: (#[0-9a-f]{6});`).exec(text)?.[1] ?? '';

const STATES: ServerState[] = ['offline', 'preparing', 'starting', 'online', 'stopping', 'crashed'];
const ledOf = (state: ServerState, installState: InstallState = 'installed'): Element => {
  const { container } = render(<StatusLed server={{ installState }} status={{ state }} />);
  return container.querySelector('.led') as Element;
};

function luminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5].map((at) => {
    const value = Number.parseInt(hex.slice(at, at + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string): number => {
  const [high = 0, low = 0] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};

describe('the lights of a server', () => {
  it('is green for a running server only', () => {
    expect(STATES.filter((state) => ledOf(state).classList.contains('led-run'))).toEqual(['online']);
    expect((['pending', 'installing', 'failed'] as const).filter((state) => ledOf('online', state).classList.contains('led-run'))).toEqual([]);
  });

  it('is yellow while a server starts, is prepared or stops', () => {
    expect(STATES.filter((state) => ledOf(state).classList.contains('led-boot'))).toEqual(['preparing', 'starting', 'stopping']);
    expect(ledOf('offline', 'installing')).toHaveClass('led-boot');
  });

  it('keeps both halos in the page, so that one fades into the other', () => {
    const { container, rerender } = render(<StatusChip server={{ installState: 'installed' }} status={{ state: 'starting' }} />);
    const halos = [...container.querySelectorAll('.led-glow')];
    expect(halos).toHaveLength(2);
    rerender(<StatusChip server={{ installState: 'installed' }} status={{ state: 'online' }} />);
    expect([...container.querySelectorAll('.led-glow')]).toEqual(halos);
    expect(container.querySelector('.led')).toHaveClass('led-run');
    expect(container).toHaveTextContent('Online');
  });

  it('reads the green in the rules of that light only', () => {
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*var\(--wf-run[^{}]*)\}/g)].map((match) => (match[1] as string).trim());
    expect(rules).toEqual(['.led-run', '.led-glow-run::after']);
    const users = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter(
      (file) => /\.tsx?$/.test(file) && !file.includes('.test.') && /led-run|--wf-run|led-boot|--wf-boot/.test(readFileSync(path.join(SRC, file), 'utf8')),
    );
    expect(users).toEqual([path.join('components', 'status.tsx')]);
  });

  it.each([
    ['dark', css],
    ['light', light],
  ])('stands out from every ground of the %s theme', (_theme, text) => {
    for (const lamp of ['--wf-run', '--wf-boot']) {
      for (const ground of ['--wf-ground', '--wf-surface', '--wf-raised']) expect(contrast(token(text, lamp), token(text, ground)), `${lamp} on ${ground}`).toBeGreaterThanOrEqual(3);
    }
  });

  it('swings slowly enough not to flash', () => {
    const seconds = [...css.matchAll(/animation: glow-(run|boot) ([\d.]+)s/g)].map((match) => [match[1], Number(match[2])]);
    expect(seconds).toEqual([
      ['run', 4],
      ['boot', 1.4],
    ]);
  });
});

describe('the light from the click on', () => {
  it('expects what the button asks for', () => {
    expect(expectedState('offline', 'start')).toBe('starting');
    expect(expectedState('crashed', 'start')).toBe('starting');
    for (const action of ['stop', 'restart', 'kill'] as const) expect(expectedState('online', action)).toBe('stopping');
    expect(expectedState('preparing', 'stop')).toBe('stopping');
    // on its way up again, also for the moment in between
    expect(expectedState('offline', 'restart')).toBe('starting');
    expect(expectedState('starting', 'restart')).toBe('starting');
  });

  it('follows the server as soon as nothing is asked or the server is further', () => {
    for (const state of STATES) expect(expectedState(state, null)).toBe(state);
    expect(expectedState('online', 'start')).toBe('online');
    expect(expectedState('offline', 'stop')).toBe('offline');
  });
});
