import { z } from 'zod';

/**
 * Request validation. Zod both *validates* and *normalises*: after `parse`, the
 * value is trimmed / lower-cased, and unknown keys are dropped. Dropping unknown
 * keys matters for security - a client cannot smuggle in an `id`, a role or a
 * `passwordHash` that the service would then trust.
 */

// Normalise first (trim + lower-case), then validate the cleaned-up value.
// 254 characters is the maximum length of an email address (RFC 5321).
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));

export const MIN_PASSWORD_LENGTH = 12;
// Upper bound so nobody can make the server run Argon2 over megabytes of input.
export const MAX_PASSWORD_LENGTH = 128;

export const registerSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(100),
  email,
  // Passwords are never trimmed or otherwise altered: whitespace may be intentional.
  password: z.string().min(MIN_PASSWORD_LENGTH).max(MAX_PASSWORD_LENGTH),
});

export const loginSchema = z.object({
  email,
  // No minimum-length rule on login: whether a password "looks too short" must not
  // reveal anything about stored accounts. The hash comparison decides.
  password: z.string().min(1).max(MAX_PASSWORD_LENGTH),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
