/**
 * Processes one health-check job.
 *
 * A failing TARGET is a result: it is saved and the job completes. A job fails, and is retried,
 * only for problems of our own: the database, or a bug in the check itself.
 *
 * Delivery is at least once. If the process dies between the request and the INSERT, the job is run
 * again and the request is repeated; the row id derived from the job keeps it to one row.
 */
import { createHash } from 'node:crypto';
import { UnrecoverableError } from 'bullmq';
import type { PrismaCheckStore } from '@pulsewatch/database';
import {
  CHECK_ERROR_TYPES,
  MonitorMissingError,
  type CheckErrorType,
  type HealthCheckEngine,
  type HealthCheckResult,
} from '@pulsewatch/health-engine';
import { describeRedisError, HEALTH_CHECK_JOB, healthCheckJobSchema, monitorIdSchema } from '@pulsewatch/queue';
import { z } from 'zod';
import type { Log } from './log.js';
import type { MonitorSource } from './monitors.js';
import { describeError, withTimeout } from './util.js';

/** A finished result that could not be saved, kept in the job so that a retry need not check again. */
const pendingResultSchema = z.strictObject({
  monitorId: monitorIdSchema,
  checkedAt: z.iso.datetime(),
  statusCode: z.int().nonnegative().nullable(),
  latencyMs: z.int().nonnegative().nullable(),
  success: z.boolean(),
  errorType: z.enum(CHECK_ERROR_TYPES).nullable(),
  errorMessage: z.string().max(1000).nullable(),
});

/** The shared payload, plus what only the worker itself adds. Anything else is rejected. */
export const workerJobDataSchema = healthCheckJobSchema
  .extend({ pendingResult: pendingResultSchema.optional() })
  .refine((data) => !data.pendingResult || data.pendingResult.monitorId === data.monitorId);

/** The part of a BullMQ job that is used here. */
export interface HealthCheckJob {
  readonly id?: string;
  readonly name: string;
  readonly data: unknown;
  readonly timestamp: number;
  /** Attempts that already failed before this one. */
  readonly attemptsMade: number;
  readonly opts: { readonly attempts?: number };
  updateData(data: z.infer<typeof workerJobDataSchema>): Promise<void>;
}

export type ProcessOutcome =
  | { outcome: 'saved' | 'duplicate'; success: boolean; errorType: CheckErrorType | null }
  | { outcome: 'skipped'; reason: 'monitor-not-found' | 'monitor-inactive' }
  | { outcome: 'monitor-deleted' };

/** A retryable failure whose message is written here, so it is safe to log and to keep in Redis. */
export class JobError extends Error {
  override readonly name = 'JobError';
}

/**
 * The primary key of the Check row this job may create. The creation time is part of it because
 * BullMQ can reuse a job id, for example after Redis lost its data.
 */
export const checkIdFor = (job: Pick<HealthCheckJob, 'id' | 'timestamp'>): string =>
  `chk_${createHash('sha256').update(`${job.id}:${job.timestamp}`).digest('hex').slice(0, 32)}`;

export interface ProcessorDependencies {
  monitors: Pick<MonitorSource, 'findForCheck'>;
  engine: HealthCheckEngine;
  checks: PrismaCheckStore;
  log: Log;
  /** How long to wait for Redis when keeping an unsaved result. */
  redisTimeoutMs?: number;
}

export function createHealthCheckProcessor({ monitors, engine, checks, log, redisTimeoutMs = 5_000 }: ProcessorDependencies) {
  return async function processHealthCheck(job: HealthCheckJob): Promise<ProcessOutcome> {
    const parsed = job.name === HEALTH_CHECK_JOB ? workerJobDataSchema.safeParse(job.data) : undefined;
    if (!parsed?.success) {
      // Neither the name nor the data is logged: they are whatever somebody put into Redis.
      log('error', 'job.invalid', { jobId: job.id });
      throw new UnrecoverableError('invalid health-check job');
    }

    const { monitorId, pendingResult } = parsed.data;
    const attempt = job.attemptsMade + 1;
    const lastAttempt = attempt >= (job.opts.attempts ?? 1);
    const context = { jobId: job.id, monitorId, attempt };

    let result: HealthCheckResult;
    if (pendingResult) {
      log('info', 'check.resumed', context);
      result = { ...pendingResult, checkedAt: new Date(pendingResult.checkedAt) };
    } else {
      const monitor = await monitors.findForCheck(monitorId).catch((error: unknown) => {
        throw new JobError(`could not read the monitor (${describeError(error)})`);
      });
      if (!monitor || !monitor.isActive) {
        const reason = monitor ? 'monitor-inactive' : 'monitor-not-found';
        log('info', 'job.skipped', { ...context, reason });
        return { outcome: 'skipped', reason };
      }

      log('info', 'check.started', context);
      result = await engine.check(monitor);
      // INTERNAL_ERROR says nothing about the target: try again, and record it only if it persists.
      if (result.errorType === 'INTERNAL_ERROR' && !lastAttempt) throw new JobError('the check failed internally');
    }

    const summary = {
      checkedAt: result.checkedAt.toISOString(),
      success: result.success,
      errorType: result.errorType,
      statusCode: result.statusCode,
      latencyMs: result.latencyMs,
    };

    try {
      const outcome = await checks.save(result, { id: checkIdFor(job) });
      log('info', 'check.completed', { ...context, ...summary, outcome });
      return { outcome, success: result.success, errorType: result.errorType };
    } catch (error) {
      if (error instanceof MonitorMissingError) {
        log('info', 'check.discarded', { ...context, reason: 'monitor-deleted' });
        return { outcome: 'monitor-deleted' };
      }

      const reason = describeError(error);
      // On the last attempt this line is what remains of the result, apart from the failed job.
      log(lastAttempt ? 'error' : 'warn', 'check.persist_failed', { ...context, ...summary, reason, lastAttempt });
      if (!pendingResult) {
        const kept = { ...result, checkedAt: result.checkedAt.toISOString() };
        await withTimeout(job.updateData({ monitorId, pendingResult: kept }), redisTimeoutMs).catch((redisError) => {
          log('warn', 'check.result_not_retained', { ...context, reason: describeRedisError(redisError) });
        });
      }
      throw new JobError(`could not save the check result (${reason})`);
    }
  };
}
