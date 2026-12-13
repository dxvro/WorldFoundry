// Variables carrying WorldFoundry's own secrets that no child process may inherit.
export const SECRET_ENV_KEYS: ReadonlySet<string> = new Set(['AUTH_TOKEN']);

const isSecretKey = (key: string): boolean => SECRET_ENV_KEYS.has(key.toUpperCase());

// Removes WorldFoundry's own secrets from an environment map (process.env after loading config).
export function stripSecretEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (isSecretKey(key)) delete env[key];
  }
}

// Builds the environment for a child process without WorldFoundry's own secrets, keeping any variables the caller sets
// on purpose for the child (Steam, Wine, Java, ...).
export function childEnv(extra?: Readonly<Record<string, string>>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isSecretKey(key)) env[key] = value;
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) env[key] = value;
  }
  return env;
}
