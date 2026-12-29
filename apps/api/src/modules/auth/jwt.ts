import { SignJWT, errors, jwtVerify } from 'jose';
import type { JwtConfig } from '../../config/env.js';

/**
 * JWT utilities (access tokens only - no refresh tokens in this phase).
 *
 * Tokens are signed with HS256 (HMAC-SHA-256) using a secret from the environment.
 * The token carries only the user's id (`sub`) plus standard claims; nothing
 * sensitive is stored in it, because a JWT is signed, not encrypted.
 */

/** The only algorithm this API signs with and accepts. */
const ALGORITHM = 'HS256';

export type TokenFailureReason = 'expired' | 'invalid';

export class TokenVerificationError extends Error {
  constructor(readonly reason: TokenFailureReason) {
    super(`Access token is ${reason}`);
    this.name = 'TokenVerificationError';
  }
}

export interface IssuedToken {
  token: string;
  /** Seconds until the token expires. */
  expiresIn: number;
}

export interface TokenService {
  sign(userId: string): Promise<IssuedToken>;
  /** Resolves with the authenticated user's id, or throws `TokenVerificationError`. */
  verify(token: string): Promise<{ userId: string }>;
}

export function createTokenService(config: JwtConfig): TokenService {
  const key = new TextEncoder().encode(config.secret);

  return {
    async sign(userId) {
      // Note: jose treats a *number* passed to setExpirationTime as an absolute
      // timestamp, so compute it explicitly from "now".
      const issuedAt = Math.floor(Date.now() / 1000);

      const token = await new SignJWT({})
        .setProtectedHeader({ alg: ALGORITHM, typ: 'JWT' })
        .setSubject(userId)
        .setIssuer(config.issuer)
        .setAudience(config.audience)
        .setIssuedAt(issuedAt)
        .setExpirationTime(issuedAt + config.expiresInSeconds)
        .sign(key);

      return { token, expiresIn: config.expiresInSeconds };
    },

    async verify(token) {
      try {
        const { payload } = await jwtVerify(token, key, {
          // Pin the algorithm: rejects `alg: none` and algorithm-confusion attacks.
          algorithms: [ALGORITHM],
          // A token minted for another service / by another issuer is not ours.
          issuer: config.issuer,
          audience: config.audience,
          // `exp` is always checked when present; requiring it means a token that
          // never expires is rejected rather than accepted forever.
          requiredClaims: ['sub', 'exp', 'iat'],
        });

        if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
          throw new TokenVerificationError('invalid');
        }
        return { userId: payload.sub };
      } catch (error) {
        if (error instanceof TokenVerificationError) throw error;
        if (error instanceof errors.JWTExpired) throw new TokenVerificationError('expired');
        // Bad signature, malformed token, wrong issuer/audience/algorithm, ...
        // Fail closed: any other problem is simply "invalid".
        throw new TokenVerificationError('invalid');
      }
    },
  };
}
