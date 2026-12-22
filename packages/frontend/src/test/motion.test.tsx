import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { Dialog } from '../components/Dialog';
import { MoreMenu } from '../components/MoreMenu';
import { CountTo } from '../components/motion';
import { DUR_BASE, DUR_FAST, DUR_MOVE, DUR_SLOW, EASE, pictureOf, useGlide, usePointerLight } from '../lib/motion';
import { FakeSocket } from './fakes';
import { baseRoutes, mockApi, offline, serverFixture } from './mockApi';

const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

// jsdom has no Web Animations: a test that wants to see one gets a stand-in that records it
interface Played {
  element: Element;
  frames: Keyframe[];
  options: KeyframeAnimationOptions;
  animation: { onfinish: (() => void) | null; oncancel: (() => void) | null };
}
let played: Played[] = [];
function withAnimations(reduced = false): void {
  Element.prototype.animate = function animate(this: Element, frames: Keyframe[], options: KeyframeAnimationOptions) {
    const animation = { onfinish: null, oncancel: null };
    played.push({ element: this, frames, options, animation });
    return animation as unknown as Animation;
  };
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduced || !query.includes('reduced-motion'), addEventListener: () => undefined, removeEventListener: () => undefined }) as unknown as MediaQueryList);
  vi.stubGlobal('innerHeight', 800);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function rect(this: Element) {
    return new DOMRect(this.textContent === 'Two' ? 100 : 0, 0, 80, 40);
  });
}
beforeEach(() => {
  played = [];
});
afterEach(() => {
  delete (Element.prototype as Partial<Element>).animate;
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('the tokens of the motion', () => {
  it('are the same in the stylesheet and in the code', () => {
    const value = (name: string): string | undefined => new RegExp(`${name}: ([^;]+);`).exec(css)?.[1];
    expect([value('--dur-fast'), value('--dur-base'), value('--dur-move'), value('--dur-slow')]).toEqual([DUR_FAST, DUR_BASE, DUR_MOVE, DUR_SLOW].map((ms) => `${ms}ms`));
    expect(value('--ease')).toBe(EASE);
  });

  it('are what every transition uses', () => {
    const own = [...css.matchAll(/transition(?:-duration)?:([^;]+);/g)].map((match) => (match[1] as string).trim()).filter((text) => /\d m?s\b|\d+m?s\b/.test(text));
    // the rule that switches every transition off
    expect(own).toEqual(['0.001ms !important']);
  });

  it('move nothing that needs a new layout', () => {
    for (const [, list = ''] of css.matchAll(/transition:([^;]+);/g)) expect(list).not.toMatch(/(?:^|[\s,])(?:all|width|height|top|left|right|bottom|margin|padding|inset|filter|backdrop-filter)\b/);
    for (const [, body = ''] of css.matchAll(/@keyframes [\w-]+ \{((?:[^{}]*\{[^{}]*\})*)/g)) {
      for (const [, name = ''] of body.matchAll(/([\w-]+):/g)) expect(['opacity', 'transform']).toContain(name);
    }
  });
});

describe('reduced motion', () => {
  const blocks = css.split('@media (prefers-reduced-motion: reduce)').slice(1);

  it('ends every animation and transition at once', () => {
    expect(blocks[0]).toMatch(/\*::before,\s+\*::after,\s+\*::backdrop \{\s+animation-duration: 0\.001ms !important;\s+animation-delay: 0ms !important;\s+animation-iteration-count: 1 !important;\s+transition-duration: 0\.001ms !important;\s+transition-delay: 0ms !important;/);
  });

  it('keeps the lights on without a pulse, and nothing gives way or comes up', () => {
    const rules = blocks[1]?.slice(0, blocks[1].indexOf('\n}')) ?? '';
    expect(rules).toMatch(/\.led-glow::after \{\s+animation: none !important;/);
    expect(rules).not.toMatch(/\.led-glow \{|display: none|opacity/);
    // everything that has a rule for being pressed
    const pressed = [...css.matchAll(/^\s*\.([\w-]+):active(?::not\([^)]*\))?[,\s]/gm)].map((match) => match[1] as string);
    expect(pressed).toEqual(expect.arrayContaining(['btn', 'tab', 'seg-btn', 'nav-link', 'press']));
    for (const name of new Set(pressed)) expect(rules).toContain(`.${name}`);
    for (const name of ['tab', 'seg-btn', 'nav-link']) expect(rules).toContain(`.${name}::before,`);
    expect(rules).toMatch(/scale: none !important/);
    expect(rules).toMatch(/\.server-card \{\s+translate: none !important/);
  });

  it('plays nothing from the code either', () => {
    withAnimations(true);
    render(<Tabs />);
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    expect(played).toEqual([]);
  });
});

function Tabs(): ReactNode {
  const [chosen, setChosen] = useState('One');
  const [, setTick] = useState(0);
  const box = useGlide<HTMLDivElement>();
  return (
    <div ref={box}>
      {['One', 'Two'].map((name) => (
        <button key={name} type="button" aria-pressed={name === chosen} onClick={() => setChosen(name)}>
          {name}
        </button>
      ))}
      <button type="button" onClick={() => setTick((tick) => tick + 1)}>
        again
      </button>
    </div>
  );
}

describe('the pill of the chosen entry', () => {
  it('glides from the old entry to the new one, and only when the choice changes', () => {
    withAnimations();
    render(<Tabs />);
    expect(played).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    expect(played).toHaveLength(1);
    expect(played[0]?.element).toBe(screen.getByRole('button', { name: 'Two' }));
    expect(played[0]?.frames[0]).toEqual({ transform: 'translate(-100px, 0px) scale(1, 1)', transformOrigin: '0 0' });
    expect(played[0]?.options.pseudoElement).toBe('::before');
    fireEvent.click(screen.getByRole('button', { name: 'again' }));
    expect(played).toHaveLength(1);
  });

  it('stays away where an entry has no size', () => {
    withAnimations();
    vi.mocked(Element.prototype.getBoundingClientRect).mockImplementation(() => new DOMRect(0, 0, 80, 0));
    render(<Tabs />);
    fireEvent.click(screen.getByRole('button', { name: 'Two' }));
    expect(played).toEqual([]);
  });

  it('is never lifted above the words by a scale of the chosen entry', () => {
    const chosen = /\.tab:is\(\[aria-current='page'\], \[aria-pressed='true'\]\),\s+\.seg-btn\[aria-pressed='true'\],\s+\.nav-link\[aria-current\] \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(chosen).toContain('scale: none;');
    expect(/transition:([^;]+);/.exec(chosen)?.[1]).not.toMatch(/scale|transform|opacity/);
    for (const rule of [".tab:active:not([aria-current='page'], [aria-pressed='true'])", ".seg-btn:active:not(:disabled, [aria-pressed='true'])", '.nav-link:active:not([aria-current])']) expect(css).toContain(rule);
  });
});

describe('forced colours', () => {
  it('leave the colour of a light to the entry it lies in', () => {
    const rules = css.slice(css.indexOf('@media (forced-colors: active)'));
    expect(rules).toMatch(/\.led \{\s+forced-color-adjust: none;\s+color: CanvasText;/);
    expect(rules).toMatch(/\.led::before \{\s+background-color: currentColor;\s+\}/);
    expect(rules).toMatch(/\.nav-link\[aria-current\] \*,[^{}]*\{\s+color: HighlightText;/);
  });
});

describe('closing', () => {
  function Page(): ReactNode {
    const [open, setOpen] = useState(true);
    return (
      <Dialog open={open} title="Question" onClose={() => setOpen(false)}>
        <input id="answer" name="answer" aria-label="Answer" />
      </Dialog>
    );
  }

  it('takes a dialog away at once and fades out a picture that nobody can reach', async () => {
    withAnimations();
    render(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByLabelText('Answer')).toBeNull();
    expect(document.querySelector('dialog[open]')).toBeNull();
    await act(async () => Promise.resolve());
    // the backdrop and the dialog
    expect(played).toHaveLength(2);
    const picture = played[1]?.element as HTMLElement;
    expect(picture).toHaveTextContent('Question');
    expect(picture).toHaveAttribute('aria-hidden', 'true');
    expect(picture.inert).toBe(true);
    expect(picture.querySelector('[id], [name], [role]')).toBeNull();
    for (const { animation } of played) animation.onfinish?.();
    expect(picture.isConnected).toBe(false);
    expect(document.body.children).toHaveLength(1);
  });

  it('has closed the dialog before the picture comes into the page', async () => {
    withAnimations();
    render(<Page />);
    const open: number[] = [];
    const append = document.body.append.bind(document.body);
    vi.spyOn(document.body, 'append').mockImplementation((...nodes) => {
      open.push(document.querySelectorAll('dialog[open]').length);
      append(...nodes);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => Promise.resolve());
    expect(open.length).toBeGreaterThan(0);
    expect(new Set(open)).toEqual(new Set([0]));
  });

  it('copies styles through the DOM and leaves those of the original as they are', () => {
    withAnimations();
    const list = document.createElement('ul');
    const item = document.createElement('li');
    item.style.width = '40%';
    list.append(item);
    document.body.append(list);
    const clone = vi.spyOn(Node.prototype, 'cloneNode').mockImplementation(function cloneNode(this: Node) {
      expect((this as HTMLElement).hasAttribute('style')).toBe(false);
      return document.importNode(this, true);
    });
    const picture = pictureOf(list) as HTMLElement;
    expect(clone).toHaveBeenCalled();
    expect((picture.firstElementChild as HTMLElement).style.width).toBe('40%');
    expect(picture.innerHTML).not.toContain('data-styled');
    expect(item.outerHTML).toBe('<li style="width: 40%;"></li>');
    expect(picture.style.listStyle).toContain('none');
  });

  it('needs no picture where nothing can be animated', async () => {
    render(<Page />);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await act(async () => Promise.resolve());
    expect(document.body.children).toHaveLength(1);
  });

  it('closes a menu for the keyboard at once, with the focus back on its button', async () => {
    withAnimations();
    const user = userEvent.setup();
    render(<MoreMenu label="More" items={[{ label: 'Copy', onSelect: () => undefined }]} />);
    await user.click(screen.getByRole('button', { name: 'More' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.getByRole('button', { name: 'More' })).toHaveFocus();
    expect(played).toHaveLength(1);
  });
});

describe('a number that runs', () => {
  it('ends on the exact value and shows it at once where nothing moves', () => {
    const { container, rerender } = render(<CountTo value={3} format={(value) => value.toFixed(0)} />);
    expect(container).toHaveTextContent('3');
    rerender(<CountTo value={12} format={(value) => value.toFixed(0)} />);
    expect(container.textContent).toBe('12');
  });

  it('starts at the old value and arrives', async () => {
    withAnimations();
    const { container, rerender } = render(<CountTo value={3} format={(value) => value.toFixed(0)} />);
    rerender(<CountTo value={12} format={(value) => value.toFixed(0)} />);
    expect(container.textContent).toBe('3');
    await waitFor(() => expect(container.textContent).toBe('12'));
  });
});

describe('the light on a server card', () => {
  const frames: FrameRequestCallback[] = [];
  const cancelled = vi.fn();
  function Cards({ shown = true }: { shown?: boolean }): ReactNode {
    return <ul onPointerMove={usePointerLight()}>{shown ? <li className="server-card">Card</li> : null}</ul>;
  }
  const move = (x: number): void => void fireEvent(screen.getByText('Card'), Object.assign(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 5 }), { pointerType: 'mouse' }));
  beforeEach(() => {
    frames.length = 0;
    cancelled.mockClear();
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
    vi.stubGlobal('cancelAnimationFrame', cancelled);
  });

  it('is moved once per frame, to the last place of the pointer', () => {
    withAnimations();
    render(<Cards />);
    const card = screen.getByText('Card');
    move(10);
    move(20);
    move(30);
    expect(frames).toHaveLength(1);
    frames[0]?.(0);
    expect(card.style.getPropertyValue('--light-x')).toBe('30px');
  });

  it('ends with the page, and the next page has one again', () => {
    withAnimations();
    const { unmount } = render(<Cards />);
    move(10);
    unmount();
    expect(cancelled).toHaveBeenCalledExactlyOnceWith(1);
    render(<Cards />);
    move(10);
    expect(frames).toHaveLength(2);
  });

  it('leaves a card alone that is gone by then', () => {
    withAnimations();
    const { rerender } = render(<Cards />);
    const card = screen.getByText('Card');
    move(10);
    rerender(<Cards shown={false} />);
    frames[0]?.(0);
    expect(card.style.getPropertyValue('--light-x')).toBe('');
  });

  it('stays where it is under reduced motion', () => {
    withAnimations(true);
    render(<Cards />);
    move(10);
    expect(frames).toEqual([]);
  });
});

describe('the first load of the overview', () => {
  const list = ['a', 'b', 'c'].map((id) => serverFixture({ id, name: `Server ${id}`, status: offline }));
  // React listens for the prefixed name where, as in jsdom, there is no AnimationEvent
  const ended = (element: Element | null | undefined): void => {
    for (const name of ['animationend', 'webkitAnimationEnd']) fireEvent(element as Element, new Event(name, { bubbles: true }));
  };
  const delays = (): string[] => screen.getAllByTestId('server-card').map((card) => card.style.animationDelay);

  it('staggers the cards once and never again on live updates', async () => {
    FakeSocket.reset();
    vi.stubGlobal('WebSocket', FakeSocket);
    window.localStorage.clear();
    window.history.replaceState(null, '', '/');
    let servers = list;
    mockApi({ ...baseRoutes(list[0] ?? {}), 'GET /api/servers': () => ({ body: { servers } }) });
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByTestId('server-card');
    expect(delays()).toEqual(['0ms', '30ms', '60ms']);

    const cards = screen.getAllByTestId('server-card');
    // an earlier card, or something inside the last one, does not end it
    ended(cards[0]);
    ended(cards[2]?.querySelector('button'));
    expect(delays()).toEqual(['0ms', '30ms', '60ms']);
    ended(cards[2]);
    expect(delays()).toEqual(['', '', '']);

    servers = [...list, serverFixture({ id: 'd', name: 'Server d', status: offline })];
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.getAllByTestId('server-card')).toHaveLength(4));
    expect(delays()).toEqual(['', '', '', '']);
    // the cards that were there are the same elements, so nothing in them starts over
    expect(screen.getAllByTestId('server-card').slice(0, 3)).toEqual(cards);
  });
});
