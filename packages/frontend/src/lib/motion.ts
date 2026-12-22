import { useCallback, useEffect, useLayoutEffect, useRef, type PointerEvent, type RefObject } from 'react';

// The motion that CSS alone cannot do. The tokens are those of styles.css (test/motion.test.ts compares them).
export const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)';
export const DUR_FAST = 120;
export const DUR_BASE = 200;
export const DUR_MOVE = 320;
export const DUR_SLOW = 450;

// False where nothing should move or nobody would see it. Everything below then does its job without a detour: the
// final state is always there first, and the animation only plays on top of it.
export function canAnimate(): boolean {
  if (typeof Element.prototype.animate !== 'function' || document.hidden) return false;
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

const SELECTED = '[aria-current], [aria-pressed="true"]';

// Lets the pill of the chosen entry (its ::before) glide from the entry that was chosen before. Goes on the box around
// the entries. Nothing is measured unless the choice has changed.
export function useGlide<T extends HTMLElement>(): RefObject<T | null> {
  const box = useRef<T>(null);
  const last = useRef<Element | null>(null);
  useLayoutEffect(() => {
    const before = last.current;
    const now = box.current?.querySelector(SELECTED) ?? null;
    last.current = now;
    if (now === before || now === null || before === null || !before.isConnected || !canAnimate()) return;
    const from = before.getBoundingClientRect();
    const to = now.getBoundingClientRect();
    if (from.width === 0 || from.height === 0 || to.width === 0 || to.height === 0) return;
    const start = `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})`;
    now.animate([{ transform: start, transformOrigin: '0 0' }, { transform: 'none', transformOrigin: '0 0' }], {
      duration: DUR_MOVE,
      easing: EASE,
      pseudoElement: '::before',
    });
  });
  return box;
}

// Clones what is in an element. The policy of the page (style-src 'self') is about style attributes, and a browser may
// apply it to a cloned one as well: the styles are taken off for the moment and set through the DOM on both sides.
function cloneContent(element: HTMLElement): DocumentFragment {
  const styled = [...element.querySelectorAll<HTMLElement | SVGElement>('[style]')].map((part) => ({ part, text: part.style.cssText }));
  for (const [index, { part }] of styled.entries()) {
    part.removeAttribute('style');
    part.dataset.styled = String(index);
  }
  const content = document.createDocumentFragment();
  content.append(...[...element.childNodes].map((node) => node.cloneNode(true)));
  for (const { part, text } of styled) {
    delete part.dataset.styled;
    part.style.cssText = text;
  }
  for (const copy of content.querySelectorAll<HTMLElement | SVGElement>('[data-styled]')) {
    copy.style.cssText = styled[Number(copy.dataset.styled)]?.text ?? '';
    delete copy.dataset.styled;
  }
  return content;
}

// A picture of an element at its place in the window: it cannot be focused, clicked or found by its id.
export function pictureOf(element: HTMLElement): HTMLElement | null {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  const picture = document.createElement('div');
  picture.className = element.className;
  picture.inert = true;
  picture.setAttribute('aria-hidden', 'true');
  picture.append(cloneContent(element));
  // an id or the name of a radio group would interfere with the page
  for (const attribute of ['id', 'name', 'role', 'aria-live']) for (const part of picture.querySelectorAll(`[${attribute}]`)) part.removeAttribute(attribute);
  Object.assign(picture.style, {
    position: 'fixed',
    inset: 'auto',
    top: `${rect.top}px`,
    left: `${rect.left}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    maxHeight: 'none',
    margin: '0',
    // it is a div, also for a list
    listStyle: 'none',
    zIndex: '60',
    pointerEvents: 'none',
    animation: 'none',
  });
  return picture;
}

function fadeOut(picture: HTMLElement, transform = 'none'): void {
  document.body.append(picture);
  const end = (): void => picture.remove();
  const animation = picture.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform }], { duration: DUR_BASE, easing: EASE, fill: 'forwards' });
  animation.onfinish = end;
  animation.oncancel = end;
}

// Closing: the element is gone at once, with everything that hangs on it (focus, keys, clicks), and only a picture of
// it fades out. Both are given as the ref of an element that is shown on a condition; the function they return runs
// right before React removes it.
export function leaving(element: HTMLElement | null): (() => void) | undefined {
  if (element === null) return undefined;
  return () => {
    if (!canAnimate()) return;
    const picture = pictureOf(element);
    if (picture === null) return;
    const scrolled = element.scrollTop;
    queueMicrotask(() => {
      // still there: hidden for a moment by React and not closed
      if (element.isConnected) return;
      fadeOut(picture, 'translateY(-4px) scale(0.98)');
      picture.scrollTop = scrolled;
    });
  };
}

// The same for the content of a dialog: the picture is that of the dialog around it, on a picture of its backdrop.
export function leavingDialog(content: HTMLElement | null): (() => void) | undefined {
  const dialog = content?.closest('dialog') ?? null;
  if (content === null || dialog === null) return undefined;
  return () => {
    if (!canAnimate() || !dialog.open) return;
    const picture = pictureOf(dialog);
    if (picture === null) return;
    const scrolled = content.querySelector('.overflow-y-auto')?.scrollTop ?? 0;
    queueMicrotask(() => {
      if (content.isConnected) return;
      const scrim = document.createElement('div');
      scrim.setAttribute('aria-hidden', 'true');
      Object.assign(scrim.style, { position: 'fixed', inset: '0', zIndex: '60', pointerEvents: 'none', background: 'var(--glass-scrim)' });
      fadeOut(scrim);
      fadeOut(picture, 'scale(0.97)');
      const body = picture.querySelector('.overflow-y-auto');
      if (body !== null) body.scrollTop = scrolled;
    });
  };
}

// The highlight on the glass of a card follows the pointer: two CSS variables, written once per frame at most and
// without rendering anything. Goes on the list around the cards as onPointerMove.
export function usePointerLight(): (event: PointerEvent<HTMLElement>) => void {
  const frame = useRef<number | null>(null);
  const target = useRef<{ card: HTMLElement; x: number; y: number } | null>(null);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
      frame.current = null;
      target.current = null;
    },
    [],
  );
  return useCallback((event) => {
    if (event.pointerType === 'touch') return;
    const card = (event.target as Element).closest<HTMLElement>('.server-card');
    if (card === null) return;
    target.current = { card, x: event.clientX, y: event.clientY };
    if (frame.current !== null || !canAnimate()) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      const last = target.current;
      target.current = null;
      if (last?.card.isConnected !== true) return;
      const rect = last.card.getBoundingClientRect();
      last.card.style.setProperty('--light-x', `${Math.round(last.x - rect.left)}px`);
      last.card.style.setProperty('--light-y', `${Math.round(last.y - rect.top)}px`);
    });
  }, []);
}
