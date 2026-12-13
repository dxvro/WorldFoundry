import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RouterProvider, useLeaveGuard, useRouter } from './router';

let proceed: (() => void) | null = null;
const ask = vi.fn((go: () => void) => {
  proceed = go;
});
let navigate: (to: string, options?: { replace?: boolean }) => void = () => undefined;

function Page({ active }: { active: boolean }): string {
  const router = useRouter();
  navigate = router.navigate;
  useLeaveGuard(active, ask);
  return `${router.route.name}${router.route.name === 'system' ? ` ${router.route.tab}` : ''}`;
}
const tree = (active: boolean) => (
  <RouterProvider>
    <div data-testid="route">
      <Page active={active} />
    </div>
  </RouterProvider>
);
const route = (): string => screen.getByTestId('route').textContent;
const settle = (): Promise<void> => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));

beforeEach(() => {
  proceed = null;
  ask.mockClear();
  window.history.pushState(null, '', '/');
});

describe('leaving a page with unsaved changes', () => {
  it('asks before a link is followed and goes on after the answer', () => {
    render(tree(true));
    act(() => navigate('/games'));
    expect(ask).toHaveBeenCalledTimes(1);
    expect([route(), window.location.pathname]).toEqual(['overview', '/']);
    act(() => proceed?.());
    expect([route(), window.location.pathname]).toEqual(['games', '/games']);
  });

  it('does not ask without changes or for the page that is open', () => {
    const view = render(tree(true));
    act(() => navigate('/?log=1'));
    expect(ask).not.toHaveBeenCalled();
    view.rerender(tree(false));
    act(() => navigate('/games'));
    expect(ask).not.toHaveBeenCalled();
    expect(route()).toBe('games');
  });

  it('keeps the page and the address when the user presses back, and goes back after the answer', async () => {
    const view = render(tree(false));
    act(() => navigate('/games'));
    act(() => navigate('/system'));
    view.rerender(tree(true));
    act(() => window.history.go(-2));
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await settle();
    expect([route(), window.location.pathname]).toEqual(['system general', '/system']);
    // the user stays, and presses back once more
    act(() => window.history.back());
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    await settle();
    expect(window.location.pathname).toBe('/system');
    act(() => proceed?.());
    await waitFor(() => expect(route()).toBe('games'));
    expect(window.location.pathname).toBe('/games');
    expect(ask).toHaveBeenCalledTimes(2);
    // forward still works, so the history was not damaged
    view.rerender(tree(false));
    act(() => window.history.forward());
    await waitFor(() => expect(route()).toBe('system general'));
  });

  it('goes back when the answer comes at once, and only once', async () => {
    const view = render(tree(false));
    act(() => navigate('/games'));
    act(() => navigate('/usage'));
    act(() => navigate('/system'));
    ask.mockImplementationOnce((go) => {
      go();
      go();
    });
    view.rerender(tree(true));
    act(() => window.history.back());
    await waitFor(() => expect(route()).toBe('usage'));
    await settle();
    expect([route(), window.location.pathname]).toEqual(['usage', '/usage']);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('does not ask when "back" stays on the page', async () => {
    const view = render(tree(false));
    act(() => navigate('/games'));
    act(() => navigate('/games?game=ark'));
    view.rerender(tree(true));
    act(() => window.history.back());
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(ask).not.toHaveBeenCalled();
    act(() => window.history.back());
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(1));
    await settle();
    expect([route(), window.location.pathname]).toEqual(['games', '/games']);
  });

  it('shows the question of the browser when the tab is closed, only while there are changes', () => {
    const view = render(tree(true));
    const close = (): boolean => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
    expect(close()).toBe(false);
    view.rerender(tree(false));
    expect(close()).toBe(true);
    view.rerender(tree(true));
    view.unmount();
    expect(close()).toBe(true);
  });
});
