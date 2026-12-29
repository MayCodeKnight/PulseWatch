import { z } from 'zod';
import { MAX_URL_LENGTH, findUrlProblem } from './monitor.url.js';

/**
 * Request validation for the monitor endpoints.
 *
 * Two rules differ from the auth schemas on purpose:
 *  - Values are NEVER trimmed, lower-cased or coerced ("300" is not accepted for 300).
 *    What the client sent is what gets stored, or the request is rejected with a reason.
 *  - Unknown keys are still dropped (as in auth), so a client cannot smuggle in `id`,
 *    `userId`, `createdAt` ... The owner always comes from the verified token.
 */

export const MONITOR_LIMITS = {
  name: { max: 100 },
  intervalSeconds: { min: 60, max: 86_400 },
  timeoutMs: { min: 1_000, max: 30_000 },
  expectedStatus: { min: 200, max: 599 },
} as const;

const name = z
  .string()
  .min(1, 'Name is required')
  .max(MONITOR_LIMITS.name.max, `must be at most ${MONITOR_LIMITS.name.max} characters`)
  .refine((value) => value.trim() === value, 'must not start or end with whitespace');

const url = z
  .string()
  .max(MAX_URL_LENGTH, `must be at most ${MAX_URL_LENGTH} characters`)
  .superRefine((value, ctx) => {
    // The message names the rule that failed - never the submitted URL.
    const problem = findUrlProblem(value);
    if (problem) ctx.addIssue({ code: 'custom', message: problem });
  });

const { intervalSeconds: interval, timeoutMs: timeout, expectedStatus: status } = MONITOR_LIMITS;

const intervalSeconds = z
  .int('must be a whole number')
  .min(interval.min, `must be at least ${interval.min} seconds`)
  .max(interval.max, `must be at most ${interval.max} seconds (24 hours)`);

const timeoutMs = z
  .int('must be a whole number')
  .min(timeout.min, `must be at least ${timeout.min} milliseconds`)
  .max(timeout.max, `must be at most ${timeout.max} milliseconds`);

const expectedStatus = z
  .int('must be a whole number')
  .min(status.min, `must be an HTTP status code from ${status.min} to ${status.max}`)
  .max(status.max, `must be an HTTP status code from ${status.min} to ${status.max}`);

/** `name` and `url` are required; the rest fall back to the database defaults when omitted. */
export const createMonitorSchema = z.object({
  name,
  url,
  intervalSeconds: intervalSeconds.optional(),
  timeoutMs: timeoutMs.optional(),
  expectedStatus: expectedStatus.optional(),
});

/** Partial update: only the fields that are present are validated and changed. */
export const updateMonitorSchema = z
  .object({
    name: name.optional(),
    url: url.optional(),
    intervalSeconds: intervalSeconds.optional(),
    timeoutMs: timeoutMs.optional(),
    expectedStatus: expectedStatus.optional(),
    isActive: z.boolean('must be true or false').optional(),
  })
  // Runs after unknown keys were dropped, so a body containing only `userId` / `id` counts as empty.
  .refine((patch) => Object.values(patch).some((value) => value !== undefined), {
    message: 'At least one updatable field is required (name, url, intervalSeconds, timeoutMs, expectedStatus, isActive)',
  });

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;

/** Query-string values always arrive as strings, so `limit` is parsed strictly here. */
export const listMonitorsQuerySchema = z.object({
  limit: z
    .string()
    .regex(/^\d{1,3}$/, 'must be a whole number')
    .transform(Number)
    .pipe(z.int().min(1, 'must be at least 1').max(MAX_PAGE_SIZE, `must be at most ${MAX_PAGE_SIZE}`))
    .optional(),
  cursor: z.string().min(1).max(256).optional(),
});

export type CreateMonitorInput = z.infer<typeof createMonitorSchema>;
export type UpdateMonitorInput = z.infer<typeof updateMonitorSchema>;
export type ListMonitorsQuery = z.infer<typeof listMonitorsQuerySchema>;
