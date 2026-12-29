import type { RequestHandler } from 'express';
import { rateLimit } from 'express-rate-limit';
import type { RateLimitPolicy } from '../config/env.js';
import { AppError } from '../lib/errors.js';

/**
 * Builds a rate limiter: "at most `policy.max` requests per client in each
 * `policy.windowMs` window". The request after that gets `429 RATE_LIMITED`.
 *
 * Create ONE limiter per protected route (login and registration each get their
 * own, so they have separate counters), and create it inside `createApp()` - never at
 * module level - so every app instance, and every test, starts with empty counters.
 *
 * Response on the 429:
 *  - body: the same `{ "error": { "code", "message" } }` shape as every other error. It is
 *    produced by the central error handler, not here.
 *  - `Retry-After`: seconds until the client may try again.
 *  - `RateLimit-Limit`, `RateLimit-Remaining`, `RateLimit-Reset`, `RateLimit-Policy`: the
 *    IETF "RateLimit header fields" draft-6 format. They are also sent on successful
 *    responses so well-behaved clients can slow down before they hit the limit.
 *    (The old `X-RateLimit-*` headers are switched off.)
 *
 * Nothing about the request (body, headers, credentials) is logged or stored.
 *
 * LIMITATIONS - read before deploying:
 *
 *  1. In-memory counters. They live in this Node process: they are lost on restart, and with
 *     N API instances (cluster, containers, serverless) every instance counts separately, so
 *     the effective limit becomes roughly N times larger. That is fine for a single API
 *     instance. For a distributed deployment pass a shared `store` (e.g. Redis) to `rateLimit()`
 *     below - deliberately not done yet.
 *
 *  2. Client identity = `req.ip`. This app does not enable Express's `trust proxy`, so `req.ip`
 *     is the TCP peer address and a client cannot choose its own identity by sending an
 *     `X-Forwarded-For` header. The flip side: behind a reverse proxy or load balancer the peer
 *     is always the proxy, so ALL clients would share one counter. When you deploy behind a
 *     proxy, set `app.set('trust proxy', <exact number of proxies in front of the app>)`. Never
 *     use `true`: that trusts a header any client can forge, which defeats this limiter.
 *     (As a courtesy, express-rate-limit logs a one-time error if the FIRST request a limiter
 *     handles carries `X-Forwarded-For` while `trust proxy` is off - a hint that this step is
 *     needed. It checks only that first request, so do not rely on it to detect a missing
 *     setting; and the message never includes the header's value.)
 *
 *  3. IPv6 addresses are grouped by their /56 prefix (library default), so a client that owns
 *     a whole IPv6 block cannot get a fresh counter by rotating addresses inside it.
 */
export function createRateLimiter(policy: RateLimitPolicy, message: string): RequestHandler {
  return rateLimit({
    windowMs: policy.windowMs,
    limit: policy.max,
    standardHeaders: 'draft-6',
    legacyHeaders: false,
    // Fail closed: if the counter store ever throws, the request is rejected with an error
    // (500) instead of being let through unlimited. (Library default; stated for clarity.)
    passOnStoreError: false,
    handler: (_req, _res, next) => next(new AppError(429, 'RATE_LIMITED', message)),
  });
}
