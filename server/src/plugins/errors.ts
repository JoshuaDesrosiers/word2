import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';

/** An error with a stable code the client can branch on, and a calm message it can show. */
export class AppError extends Error {
  constructor(
    public code: string,
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export const E = {
  invalid: (message = 'That does not look right.', extra: Record<string, unknown> = {}) => new AppError('invalid', 400, message, extra),
  unauthenticated: (message = 'Sign in to continue.', extra: Record<string, unknown> = {}) => new AppError('unauthenticated', 401, message, extra),
  forbidden: (message = 'You cannot do that.') => new AppError('forbidden', 403, message),
  restricted: (message = 'This part of word² is paused for your account.', until: string | null = null) =>
    new AppError('restricted', 403, message, { until }),
  private: (message = 'This account is private.') => new AppError('private', 403, message),
  patronOnly: (message = 'Illustrations are for Patrons.') => new AppError('patron_only', 403, message),
  notFound: (message = 'Nothing here.') => new AppError('not_found', 404, message),
  conflict: (message = 'That conflicts with what is already there.') => new AppError('conflict', 409, message),
  exists: (message = 'That already exists.') => new AppError('already_exists', 409, message),
  notYourTurn: (message = 'It is not your turn.') => new AppError('not_your_turn', 409, message),
  rule: (reason: string, message: string) => new AppError('rule', 422, message, { reason }),
  maintenance: (message: string, until: string | null) => new AppError('maintenance', 503, message, { until }),
  unconfigured: () => new AppError('payments_unconfigured', 503, 'Payments are not switched on yet.'),
};

export interface Metrics {
  errors: number[]; // epoch ms of recent 5xx responses
}

export function registerErrors(app: FastifyInstance, metrics: Metrics): void {
  app.setNotFoundHandler((_req, reply) => {
    void reply.code(404).send({ error: 'not_found', message: 'Nothing here.' });
  });
  app.setErrorHandler((err: FastifyError | AppError | ZodError | Error, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      if (typeof err.extra.retryAfter === 'number') void reply.header('Retry-After', String(err.extra.retryAfter));
      return reply.code(err.status).send({ error: err.code, message: err.message, ...err.extra });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'invalid', message: 'Some of that does not look right.', issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    const e = err as FastifyError & { code?: string; constraint?: string };
    // postgres errors
    if (typeof e.code === 'string' && /^\d{2}[0-9A-Z]{3}$/.test(e.code)) {
      if (e.code === '23505') return reply.code(409).send({ error: 'conflict', message: 'That already exists.' });
      if (e.code === '23503') return reply.code(404).send({ error: 'not_found', message: 'Nothing here.' });
      if (e.code === '23514' || e.code === '22P02' || e.code === '22001') return reply.code(400).send({ error: 'invalid', message: 'That does not look right.' });
    }
    if (typeof e.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: 'invalid', message: e.statusCode === 413 ? 'That is too large.' : 'That request could not be read.' });
    }
    req.log.error({ err }, 'unhandled error');
    metrics.errors.push(Date.now());
    if (metrics.errors.length > 500) metrics.errors.splice(0, metrics.errors.length - 500);
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong on our side. Try again in a moment.' });
  });
}
