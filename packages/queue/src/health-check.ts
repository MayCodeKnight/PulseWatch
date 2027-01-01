/**
 * The health-check queue: what producers and the worker must agree on.
 * Definitions only. Scheduling and processing live in apps/worker.
 */
import { Queue, type DefaultJobOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { describeRedisError, wasReportedByConnection } from './redis.js';

/** Namespace of all PulseWatch keys in Redis. A Worker must use the same one, or it sees no jobs. */
export const QUEUE_PREFIX = 'pulsewatch';
export const HEALTH_CHECK_QUEUE = 'health-checks';
export const HEALTH_CHECK_JOB = 'run-health-check';

/** Shape of a monitor id (a cuid). No ":" on purpose: BullMQ gives it a meaning in ids. */
export const monitorIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/**
 * Only the id. The worker reads the monitor from PostgreSQL when the job runs, so a job never
 * carries an outdated URL or settings, and Redis never holds what a user entered.
 * Strict: a payload that tries to bring a URL or a timeout is rejected, not partly used.
 */
export const healthCheckJobSchema = z.strictObject({ monitorId: monitorIdSchema });
export type HealthCheckJobData = z.infer<typeof healthCheckJobSchema>;

const SCHEDULER_PREFIX = 'monitor-';

/** One recurring schedule per monitor, under an id derived from the monitor's. */
export const schedulerIdFor = (monitorId: string): string => `${SCHEDULER_PREFIX}${monitorId}`;
export const isMonitorSchedulerId = (schedulerId: string): boolean => schedulerId.startsWith(SCHEDULER_PREFIX);

/**
 * Retries exist for our own infrastructure (database, Redis), never for a failing target: that is
 * a result. Waits of about 5, 10, 20, 40 and 80 s, so a restart of the database is survived.
 * Finished jobs are only kept briefly, to bound Redis memory; results live in PostgreSQL.
 */
export const HEALTH_CHECK_JOB_OPTIONS = {
  attempts: 6,
  backoff: { type: 'exponential', delay: 5_000, jitter: 0.2 },
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
} satisfies DefaultJobOptions;

export type HealthCheckQueue = Queue<HealthCheckJobData, unknown, typeof HEALTH_CHECK_JOB>;

export interface HealthCheckQueueSettings {
  /** Tests use their own prefix so that they never touch real jobs. */
  prefix?: string;
  log?: (message: string) => void;
}

/**
 * The caller keeps ownership of `connection`: close the queue first, then the connection.
 */
export function createHealthCheckQueue(
  connection: Redis,
  { prefix = QUEUE_PREFIX, log = (message) => console.error(message) }: HealthCheckQueueSettings = {},
): HealthCheckQueue {
  const queue: HealthCheckQueue = new Queue(HEALTH_CHECK_QUEUE, {
    connection,
    prefix,
    defaultJobOptions: HEALTH_CHECK_JOB_OPTIONS,
  });

  // Without a listener, BullMQ prints the raw error object, which can include AUTH arguments.
  queue.on('error', (error) => {
    if (!wasReportedByConnection(error)) log(`[queue] ${HEALTH_CHECK_QUEUE}: ${describeRedisError(error)}`);
  });

  return queue;
}
