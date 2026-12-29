import { z } from 'zod';

/**
 * Typed, validated application configuration.
 *
 * Everything security-relevant is read from environment variables and validated
 * once at startup. If anything is missing or weak, `loadConfig` throws a
 * `ConfigError` and the server refuses to start ("fail closed") instead of
 * running with an insecure default.
 */

export interface JwtConfig {
  /** HMAC key used to sign and verify access tokens (HS256). */
  secret: string;
  issuer: string;
  audience: string;
  /** Lifetime of an access token, in seconds. */
  expiresInSeconds: number;
}

/** "At most `max` requests per client IP in each `windowMs` window." */
export interface RateLimitPolicy {
  /** Length of the counting window, in milliseconds. */
  windowMs: number;
  /** Requests allowed per client IP within one window. Request number max + 1 gets a 429. */
  max: number;
}

export interface RateLimitConfig {
  login: RateLimitPolicy;
  register: RateLimitPolicy;
}

export interface AppConfig {
  jwt: JwtConfig;
  rateLimit: RateLimitConfig;
}

/** HS256 needs a key of at least 256 bits (RFC 7518 §3.2). */
export const MIN_JWT_SECRET_LENGTH = 32;

/**
 * Initial rate limits - the one place to read or change the defaults.
 * They can also be overridden per environment with the RATE_LIMIT_* variables
 * (see .env.example). Reasoning:
 *
 *  - login: 10 per 15 minutes per IP. A person mistyping a password needs a handful of
 *    tries; a guessing script needs thousands. 10 leaves room for a few people sharing one
 *    office/campus IP while capping an attacker at 960 guesses per IP per day. Every login
 *    request counts (not only failures) because each one costs a 64 MiB Argon2 verification,
 *    so successful logins are also a CPU/memory cost an attacker could otherwise multiply.
 *  - register: 5 per hour per IP. Legitimate users register once. This also throttles
 *    probing for registered addresses through the 409 response, and database spam.
 */
export const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  login: { windowMs: 15 * 60 * 1000, max: 10 },
  register: { windowMs: 60 * 60 * 1000, max: 5 },
};

/** Bounds for the RATE_LIMIT_* variables: a typo can tighten the limiter, but cannot effectively disable it. */
const RATE_LIMIT_MAX_RANGE = { min: 1, max: 1000 } as const;
const RATE_LIMIT_WINDOW_SECONDS_RANGE = { min: 1, max: 24 * 60 * 60 } as const;

function rateLimitMax(defaultValue: number) {
  return z.coerce
    .number()
    .int()
    .min(RATE_LIMIT_MAX_RANGE.min, `must be at least ${RATE_LIMIT_MAX_RANGE.min}`)
    .max(RATE_LIMIT_MAX_RANGE.max, `must be at most ${RATE_LIMIT_MAX_RANGE.max}`)
    .default(defaultValue);
}

function rateLimitWindowSeconds(defaultMs: number) {
  return z.coerce
    .number()
    .int()
    .min(RATE_LIMIT_WINDOW_SECONDS_RANGE.min, `must be at least ${RATE_LIMIT_WINDOW_SECONDS_RANGE.min}`)
    .max(RATE_LIMIT_WINDOW_SECONDS_RANGE.max, `must be at most ${RATE_LIMIT_WINDOW_SECONDS_RANGE.max} (24 hours)`)
    .default(defaultMs / 1000);
}

const envSchema = z.object({
  // No default on purpose: a missing secret must stop the server, never fall back.
  JWT_SECRET: z
    .string({ error: 'is required' })
    .min(MIN_JWT_SECRET_LENGTH, `must be at least ${MIN_JWT_SECRET_LENGTH} characters long`),
  JWT_ISSUER: z.string().trim().min(1).default('pulsewatch-api'),
  JWT_AUDIENCE: z.string().trim().min(1).default('pulsewatch-clients'),
  JWT_EXPIRES_IN_SECONDS: z.coerce
    .number()
    .int()
    .min(60, 'must be at least 60')
    .max(7 * 24 * 60 * 60, 'must be at most 604800 (7 days)')
    .default(60 * 60),
  RATE_LIMIT_LOGIN_MAX: rateLimitMax(DEFAULT_RATE_LIMITS.login.max),
  RATE_LIMIT_LOGIN_WINDOW_SECONDS: rateLimitWindowSeconds(DEFAULT_RATE_LIMITS.login.windowMs),
  RATE_LIMIT_REGISTER_MAX: rateLimitMax(DEFAULT_RATE_LIMITS.register.max),
  RATE_LIMIT_REGISTER_WINDOW_SECONDS: rateLimitWindowSeconds(DEFAULT_RATE_LIMITS.register.windowMs),
});

/** Thrown when configuration is missing or invalid. The message never contains values. */
export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = envSchema.safeParse(env);

  if (!result.success) {
    // Only variable names and rule descriptions are reported - never the values,
    // so a half-typed secret cannot end up in a log.
    const problems = result.error.issues.map((issue) => {
      const name = issue.path.join('.') || 'environment';
      return `  - ${name}: ${issue.message}`;
    });
    throw new ConfigError(`Invalid configuration:\n${problems.join('\n')}`);
  }

  const parsed = result.data;

  return {
    jwt: {
      secret: parsed.JWT_SECRET,
      issuer: parsed.JWT_ISSUER,
      audience: parsed.JWT_AUDIENCE,
      expiresInSeconds: parsed.JWT_EXPIRES_IN_SECONDS,
    },
    rateLimit: {
      login: { windowMs: parsed.RATE_LIMIT_LOGIN_WINDOW_SECONDS * 1000, max: parsed.RATE_LIMIT_LOGIN_MAX },
      register: { windowMs: parsed.RATE_LIMIT_REGISTER_WINDOW_SECONDS * 1000, max: parsed.RATE_LIMIT_REGISTER_MAX },
    },
  };
}
