import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { applyStandaloneViewport } from '../lib/standalone';
import { THEME_COLOR, applyTheme } from '../lib/theme';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PUBLIC_DIR = path.join(ROOT, 'public');

function expectPublicFile(webPath: string): void {
  expect(webPath.startsWith('/'), `expected root-relative path, got ${webPath}`).toBe(true);
  const full = path.resolve(PUBLIC_DIR, webPath.slice(1));
  expect(full.startsWith(`${PUBLIC_DIR}${path.sep}`), `path escapes public/: ${webPath}`).toBe(true);
  expect(existsSync(full) && statSync(full).isFile(), `missing public file: ${webPath}`).toBe(true);
}

interface ManifestIcon {
  src: string;
  sizes: string;
  type: string;
  purpose?: string;
}

interface WebManifest {
  id: string;
  name: string;
  short_name: string;
  description: string;
  lang: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: ManifestIcon[];
}

const originalMatchMedia = Object.getOwnPropertyDescriptor(window, 'matchMedia');
const originalStandalone = Object.getOwnPropertyDescriptor(window.navigator, 'standalone');

function addViewportMeta(content = 'width=device-width, initial-scale=1'): HTMLMetaElement {
  const meta = document.createElement('meta');
  meta.name = 'viewport';
  meta.content = content;
  document.head.append(meta);
  return meta;
}

function setMatchMedia(matchesStandalone: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (query: string) => ({ matches: query === '(display-mode: standalone)' && matchesStandalone }),
  });
}

function setNavigatorStandalone(value: boolean): void {
  Object.defineProperty(window.navigator, 'standalone', {
    configurable: true,
    value,
  });
}

describe('web app manifest and home-screen metadata', () => {
  afterEach(() => {
    document.querySelectorAll('meta[name="theme-color"], meta[name="viewport"]').forEach((node) => node.remove());
    delete document.documentElement.dataset.theme;
    if (originalMatchMedia === undefined) {
      Reflect.deleteProperty(window, 'matchMedia');
    } else {
      Object.defineProperty(window, 'matchMedia', originalMatchMedia);
    }
    if (originalStandalone === undefined) {
      Reflect.deleteProperty(window.navigator, 'standalone');
    } else {
      Object.defineProperty(window.navigator, 'standalone', originalStandalone);
    }
  });

  it('references only files that exist in public/ from index.html', () => {
    const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const hrefs = [...html.matchAll(/<link\b[^>]*\bhref="([^"]+)"/gi)].map((match) => match[1] ?? '');
    expect(hrefs.length).toBeGreaterThanOrEqual(3);
    for (const href of hrefs) expectPublicFile(href);

    expect(html).toMatch(/<link\b[^>]*\brel="manifest"[^>]*\bhref="\/app\.webmanifest"/i);
    expect(html).toMatch(/<link\b[^>]*\brel="apple-touch-icon"[^>]*\bsizes="180x180"[^>]*\bhref="\/apple-touch-icon\.png"/i);
    expect(html).toMatch(/<meta\b[^>]*\bname="viewport"[^>]*\bcontent="width=device-width, initial-scale=1"/i);
    expect(html).not.toMatch(/viewport-fit/i);
    expect(html).toMatch(/<meta\b[^>]*\bname="apple-mobile-web-app-title"[^>]*\bcontent="WorldFoundry"/i);
    expect(html).toMatch(/<meta\b[^>]*\bname="apple-mobile-web-app-status-bar-style"[^>]*\bcontent="default"/i);
    expect(html).toMatch(new RegExp(`<meta\\b[^>]*\\bname="theme-color"[^>]*\\bcontent="${THEME_COLOR.dark}"`, 'i'));
  });

  it('defines a valid app.webmanifest whose icons all exist in public/', () => {
    const manifest = JSON.parse(readFileSync(path.join(PUBLIC_DIR, 'app.webmanifest'), 'utf8')) as WebManifest;
    expect(manifest).toMatchObject({
      id: '/',
      name: 'WorldFoundry',
      short_name: 'WorldFoundry',
      lang: 'en',
      start_url: '/',
      scope: '/',
      display: 'standalone',
      background_color: THEME_COLOR.dark,
      theme_color: THEME_COLOR.dark,
    });
    expect(manifest.description.trim().length).toBeGreaterThan(0);
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect(manifest.icons.length).toBeGreaterThanOrEqual(4);

    for (const icon of manifest.icons) expectPublicFile(icon.src);

    expect(manifest.icons).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' }),
        expect.objectContaining({ src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }),
        expect.objectContaining({ src: '/favicon.svg', sizes: 'any', type: 'image/svg+xml' }),
      ]),
    );
  });

  it('keeps the theme-color meta tag aligned with the active theme', () => {
    const meta = document.createElement('meta');
    meta.name = 'theme-color';
    meta.content = THEME_COLOR.dark;
    document.head.append(meta);

    applyTheme('light');
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(meta.content).toBe(THEME_COLOR.light);

    applyTheme('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(meta.content).toBe(THEME_COLOR.dark);
  });

  it('leaves the viewport meta tag unchanged in a normal browser tab', () => {
    const meta = addViewportMeta();

    // tolerates a missing matchMedia as in jsdom
    Reflect.deleteProperty(window, 'matchMedia');
    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1');

    setMatchMedia(false);
    setNavigatorStandalone(false);
    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1');
  });

  it('adds viewport-fit=cover once when running as an installed app', () => {
    const meta = addViewportMeta();

    setMatchMedia(true);
    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');

    // calling it again is harmless
    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');
  });

  it('adds viewport-fit=cover on iOS standalone even without matchMedia', () => {
    const meta = addViewportMeta();

    Reflect.deleteProperty(window, 'matchMedia');
    setNavigatorStandalone(true);
    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');

    applyStandaloneViewport();
    expect(meta.content).toBe('width=device-width, initial-scale=1, viewport-fit=cover');
  });
});
