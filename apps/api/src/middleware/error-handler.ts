import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError } from '../lib/errors.js';

/**
 * Central error handling. Every route and middleware can simply `throw`
 * (Express 5 forwards errors from async handlers automatically) and this is the
 * one place that decides what the client sees.
 *
 * Rules:
 *  - Client-safe errors (AppError, validation, bad JSON) get a precise response.
 *  - Everything else becomes a generic 500. The error's message is NEVER sent to
 *    the client and NEVER logged, because messages from libraries such as Prisma
 *    or body-parser can embed request data (passwords, hashes, SQL, ...).
 */

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: Array<{ field: string; message: string }>;
  };
}

function send(res: Parameters<ErrorRequestHandler>[2], status: number, body: ErrorBody) {
  res.status(status).json(body);
}

export const notFoundHandler: RequestHandler = (_req, res) => {
  send(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found' } });
};

/** Errors raised by express.json() (body-parser) carry an HTTP status and a `type`. */
function getBodyParserFailure(err: unknown): { status: number; code: string; message: string } | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const { status, type } = err as { status?: unknown; type?: unknown };
  if (typeof status !== 'number' || status < 400 || status >= 500) return undefined;

  switch (type) {
    case 'entity.parse.failed':
      // Also raised for valid JSON that is not an object/array (e.g. `7` or `"text"`): strict mode.
      return { status: 400, code: 'INVALID_JSON', message: 'Request body must be a valid JSON object' };
    case 'entity.too.large':
      return { status: 413, code: 'PAYLOAD_TOO_LARGE', message: 'Request body is too large' };
    default:
      return { status, code: 'BAD_REQUEST', message: 'The request could not be processed' };
  }
}

// Express recognises error handlers by their 4-argument signature, so `_next` must stay.
export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }

  if (err instanceof AppError) {
    res.set(err.headers);
    send(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }

  if (err instanceof ZodError) {
    // Only the field path and the rule message are returned. Zod does not echo the
    // submitted value, so a rejected password is never reflected back.
    send(res, 400, {
      error: {
        code: 'VALIDATION_ERROR',
        message: 'The request contains invalid data',
        details: err.issues.map((issue) => ({
          field: issue.path.join('.') || 'body',
          message: issue.message,
        })),
      },
    });
    return;
  }

  const bodyFailure = getBodyParserFailure(err);
  if (bodyFailure) {
    send(res, bodyFailure.status, { error: { code: bodyFailure.code, message: bodyFailure.message } });
    return;
  }

  // Unexpected failure: log only the error's type, never its message or stack.
  const name = err instanceof Error ? err.name : typeof err;
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
  console.error('Unhandled error while processing request', { name, code });

  send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
};
