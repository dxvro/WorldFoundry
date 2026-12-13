// Small per-device preferences (a collapsed sidebar). Storage can be refused; the default then applies.
export function readFlag(key: string, fallback: boolean): boolean {
  try {
    const value = window.localStorage.getItem(key);
    return value === null ? fallback : value === '1';
  } catch {
    return fallback;
  }
}

export function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // nothing to do: the preference lasts until the page is reloaded
  }
}

// Several choices under one key. Each field only accepts the values that are offered today, so damaged text or a choice
// of an older version falls back to the default.
export function readChoices<T extends Record<string, string>>(key: string, offered: { [K in keyof T]: readonly T[K][] }, fallback: T): T {
  let stored: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? '{}') as unknown;
    if (typeof parsed === 'object' && parsed !== null) stored = parsed as Record<string, unknown>;
  } catch {
    // damaged or refused: the defaults apply
  }
  const result = { ...fallback };
  for (const field of Object.keys(offered) as (keyof T)[]) {
    const value = offered[field].find((entry) => entry === stored[field as string]);
    if (value !== undefined) result[field] = value;
  }
  return result;
}

export function writeChoices(key: string, value: Record<string, string>): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // nothing to do: the choice lasts until the page is reloaded
  }
}
