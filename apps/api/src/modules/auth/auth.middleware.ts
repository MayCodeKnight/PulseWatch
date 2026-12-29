import type { Request, RequestHandler } from 'express';
import { AppError } from '../../lib/errors.js';
import { TokenVerificationError, type TokenService } from './jwt.js';

/** What the middleware learns about the caller from a verified token. */
export interface AuthContext {
  userId: string;
}

declare global {
  // Adds `req.auth` to Express's Request type. It is set ONLY by `requireAuth`,
  // never from anything the client sends in the body, query or custom headers.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

// "Bearer <token>": the scheme is case-insensitive (RFC 7235), the token is a
// single run of base64url / JWT characters with no spaces.
const BEARER_HEADER = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

const challenge = (extra = '') => ({ 'WWW-Authenticate': `Bearer realm="pulsewatch"${extra}` });

/**
 * Express middleware that protects a route. A request gets through only if it
 * carries `Authorization: Bearer <jwt>` and the JWT's signature, algorithm,
 * issuer, audience and expiry all check out. It then sets `req.auth.userId`.
 */
export function createRequireAuth(tokens: TokenService): RequestHandler {
  return async (req, _res, next) => {
    const header = req.headers.authorization;
    const match = header === undefined ? null : BEARER_HEADER.exec(header);

    if (!match) {
      throw new AppError(401, 'AUTH_REQUIRED', 'Authentication required: send "Authorization: Bearer <token>"', challenge());
    }

    try {
      const { userId } = await tokens.verify(match[1]!);
      req.auth = { userId };
      next();
    } catch (error) {
      if (error instanceof TokenVerificationError && error.reason === 'expired') {
        throw new AppError(401, 'TOKEN_EXPIRED', 'The access token has expired', challenge(', error="invalid_token", error_description="expired"'));
      }
      if (error instanceof TokenVerificationError) {
        throw new AppError(401, 'TOKEN_INVALID', 'The access token is not valid', challenge(', error="invalid_token"'));
      }
      throw error;
    }
  };
}

/** Reads the authenticated user inside a protected handler. */
export function getAuth(req: Request): AuthContext {
  if (!req.auth) {
    // Only reachable if a route forgot to use `requireAuth` - fail closed.
    throw new AppError(401, 'AUTH_REQUIRED', 'Authentication required', challenge());
  }
  return req.auth;
}
