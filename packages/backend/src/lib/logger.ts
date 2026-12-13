export interface Logger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export interface SerializedError {
  type: string;
  message: string;
  stack: string;
  [key: string]: unknown;
}

// Node attaches the full argument list (spawnargs, cmd) to child_process errors, and game passwords are arguments
const DROPPED_ERROR_KEYS: ReadonlySet<string> = new Set(['spawnargs', 'cmd']);

function isErrorLike(value: unknown): value is Record<string, unknown> {
  return value instanceof Error || (typeof value === 'object' && value !== null && ('spawnargs' in value || 'cmd' in value));
}

function serializeErrorInner(error: unknown, seen: WeakSet<object>): SerializedError {
  if (typeof error !== 'object' || error === null) {
    return { type: typeof error, message: String(error), stack: '' };
  }
  if (seen.has(error)) {
    return { type: 'Circular', message: '[Circular]', stack: '' };
  }
  seen.add(error);
  try {
    const record = error as Record<string, unknown>;
    const type =
      error instanceof Error
        ? error.constructor.name || error.name || 'Error'
        : typeof record['name'] === 'string' && record['name'] !== ''
          ? record['name']
          : 'Object';
    const message = error instanceof Error ? error.message : typeof record['message'] === 'string' ? record['message'] : '';
    const stack = error instanceof Error ? (error.stack ?? '') : typeof record['stack'] === 'string' ? record['stack'] : '';
    const out: SerializedError = { type, message, stack };
    for (const key of Object.keys(record)) {
      if (key === 'type' || key === 'message' || key === 'stack' || DROPPED_ERROR_KEYS.has(key)) continue;
      const value = record[key];
      if (key === 'cause' && value !== undefined) {
        out['cause'] = serializeErrorInner(value, seen);
      } else if (key === 'errors' && Array.isArray(value)) {
        out['errors'] = value.map((entry: unknown) => (isErrorLike(entry) ? serializeErrorInner(entry, seen) : entry));
      } else if (isErrorLike(value)) {
        out[key] = serializeErrorInner(value, seen);
      } else {
        out[key] = value;
      }
    }
    // cause and AggregateError.errors are non-enumerable in Node, so read them explicitly
    if (error instanceof Error && error.cause !== undefined && !('cause' in out)) {
      out['cause'] = serializeErrorInner(error.cause, seen);
    }
    if (error instanceof AggregateError && !('errors' in out)) {
      out['errors'] = error.errors.map((entry: unknown) => (isErrorLike(entry) ? serializeErrorInner(entry, seen) : entry));
    }
    return out;
  } finally {
    seen.delete(error);
  }
}

export function serializeError(error: unknown): SerializedError {
  return serializeErrorInner(error, new WeakSet());
}
