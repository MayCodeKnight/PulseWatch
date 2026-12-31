/**
 * The health-check queue: what the producer (API) and the consumer (worker) must agree on.
 * Definitions only. Nothing here schedules or processes a job.
 */
import { Queue, type DefaultJobOptions } from 'bullmq';
import type { Redis } from 'ioredis';
import { describeRedisError, wasReportedByConnection } from './redis.js';

/** Namespace of all PulseWatch keys in Redis. A Worker must use the same one, or it sees no jobs. */
export const QUEUE_PREFIX = 'pulsewatch';
export const HEALTH_CHECK_QUEUE = 'health-checks';
export const HEALTH_CHECK_JOB = 'run-health-check';

/**
 * Only the id. The worker reads the monitor from PostgreSQL when the job runs, so a job never
 * carries an outdated URL or settings, and Redis never holds what a user entered.
 */
export interface HealthCheckJobData {
  monitorId: string;
}

/** Results are stored in PostgreSQL, so finished jobs are only kept briefly, to bound Redis memory. */
export const HEALTH_CHECK_JOB_OPTIONS = {
  removeOnComplete: { count: 1000 },
  removeOnFail: { count: 5000 },
} satisfies DefaultJobOptions;

export type HealthCheckQueue = Queue<HealthCheckJobData, void, typeof HEALTH_CHECK_JOB>;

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
