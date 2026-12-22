import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import type { ErrorBody } from '../contract.js';
import type { MessageParams, MessageRef, Msg } from '../messages.js';
import { seesServer, type Principal } from './permissions.js';

export type { ErrorBody };

export class AppError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    details?: unknown,
    // the dynamic parts of the message (host, name, number, ...) for clients that translate by code
    readonly params?: MessageParams,
    // set when the text is not the one the code stands for (a wrapper around another error)
    readonly ref?: MessageRef,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'AppError';
    // params double as details where there are none, so a client that only reads details finds them as well
    this.details = details ?? params;
  }

  readonly details?: unknown;
}

// Strips the holding server's id and name from a PORT_IN_USE error when the reader may not see that server
// (or when no single user is behind the call, such as autostart, crash-restart or a backup restart).
export function redactPortInUse(error: AppError, principal: Principal | null = null): AppError {
  if (error.code !== 'PORT_IN_USE' || typeof error.details !== 'object' || error.details === null) return error;
  const details = error.details as Record<string, unknown>;
  const serverId = details['serverId'];
  if (typeof serverId !== 'string') return error;
  if (principal != null && seesServer(principal, serverId)) return error;
  const port = typeof details['port'] === 'number' ? details['port'] : undefined;
  const message =
    port === undefined
      ? 'The port is already used by another server. Please set a different port in the server properties.'
      : `Port ${port} is already used by another server. Please set a different port in the server properties.`;
  return new AppError(error.statusCode, error.code, message, port === undefined ? undefined : { port }, port === undefined ? undefined : { port });
}

// The reference of an error: its code is the key, its params the dynamic parts
export const errorRef = (error: AppError): MessageRef =>
  error.ref ?? (error.params === undefined ? { key: error.code } : { key: error.code, params: error.params });

// The message of a failure for a status, console or job field: the error itself for an AppError, otherwise the fallback.
// Never names another server on PORT_IN_USE, because these fields have no single reader and operators of the server read them.
export const errorMsg = (error: unknown, fallback: Msg): Msg => {
  if (!(error instanceof AppError)) return fallback;
  const safe = redactPortInUse(error);
  return { text: safe.message, ref: errorRef(safe) };
};

function body(code: string, message: string, details?: unknown, params?: MessageParams): ErrorBody {
  return { error: { code, message, ...(details === undefined ? {} : { details }), ...(params === undefined ? {} : { params }) } };
}

export function errorHandler(error: unknown, request: FastifyRequest, reply: FastifyReply): void {
  if (error instanceof AppError) {
    const safe = redactPortInUse(error, request.principal);
    void reply.status(safe.statusCode).send(body(safe.code, safe.message, safe.details, safe.params));
    return;
  }
  if (error instanceof ZodError) {
    void reply.status(400).send(
      body(
        'VALIDATION_ERROR',
        'The request contains invalid data.',
        error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      ),
    );
    return;
  }
  const fastifyError = error as Partial<FastifyError>;
  if (fastifyError.validation !== undefined || fastifyError.statusCode === 400) {
    void reply.status(400).send(body('VALIDATION_ERROR', 'The request contains invalid data.'));
    return;
  }
  if (fastifyError.statusCode === 403) {
    void reply.status(403).send(body('FORBIDDEN', 'Access to this address is not allowed.'));
    return;
  }
  if (fastifyError.statusCode === 413) {
    void reply.status(413).send(body('PAYLOAD_TOO_LARGE', 'The request is too large.'));
    return;
  }
  if (fastifyError.statusCode === 415) {
    void reply.status(415).send(body('UNSUPPORTED_MEDIA_TYPE', 'The content type of the request is not supported.'));
    return;
  }
  request.log.error({ err: error }, 'Unexpected error');
  void reply.status(500).send(body('INTERNAL_ERROR', 'An internal error occurred.'));
}

export function notFoundHandler(request: FastifyRequest, reply: FastifyReply): void {
  void reply
    .status(404)
    .send(body('NOT_FOUND', `The resource ${request.method} ${request.url.split('?')[0] ?? ''} was not found.`));
}
