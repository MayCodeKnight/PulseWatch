/**
 * The running worker: a BullMQ consumer for health-check jobs and the reconciler that keeps their
 * schedules. Everything it talks to is passed in; it opens and closes no connection of its own
 * apart from those BullMQ derives from `consumer`.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { UnrecoverableError, Worker } from 'bullmq';
import type { PrismaCheckStore } from '@pulsewatch/database';
import type { HealthCheckEngine } from '@pulsewatch/health-engine';
import {
  createHealthCheckQueue,
  describeRedisError,
  HEALTH_CHECK_QUEUE,
  monitorIdSchema,
  QUEUE_PREFIX,
} from '@pulsewatch/queue';
import type { Redis } from 'ioredis';
import type { Log } from './log.js';
import type { MonitorSource } from './monitors.js';
import { createHealthCheckProcessor, JobError, type ProcessOutcome } from './processor.js';
import { createReconciler } from './reconciler.js';

export interface WorkerRuntimeDependencies {
  /** For the BullMQ worker: commands wait for Redis. */
  consumer: Redis;
  /** For the reconciler: commands fail while Redis is away. */
  producer: Redis;
  monitors: MonitorSource;
  checks: PrismaCheckStore;
  engine: HealthCheckEngine;
  log: Log;
  concurrency: number;
  reconcileIntervalMs: number;
  /** Tests use their own prefix so that they never touch real jobs. */
  prefix?: string;
  minIntervalSeconds?: number;
}

export function createWorkerRuntime({
  consumer,
  producer,
  monitors,
  checks,
  engine,
  log,
  concurrency,
  reconcileIntervalMs,
  prefix = QUEUE_PREFIX,
  minIntervalSeconds,
}: WorkerRuntimeDependencies) {
  const queue = createHealthCheckQueue(producer, {
    prefix,
    log: (message) => log('warn', 'queue.error', { message }),
  });
  const reconciler = createReconciler({
    queue,
    listActiveMonitors: () => monitors.listActive(),
    isRedisReady: () => producer.status === 'ready',
    log,
    intervalMs: reconcileIntervalMs,
    minIntervalSeconds,
  });

  const processHealthCheck = createHealthCheckProcessor({ monitors, engine, checks, log });
  let activeJobs = 0;
  const worker = new Worker<unknown, ProcessOutcome>(
    HEALTH_CHECK_QUEUE,
    async (job) => {
      activeJobs += 1;
      try {
        return await processHealthCheck(job);
      } finally {
        activeJobs -= 1;
      }
    },
    { connection: consumer, prefix, concurrency, autorun: false },
  );

  // BullMQ repeats a connection error at every retry: report each kind once until a job succeeds.
  let lastError: string | undefined;
  worker.on('error', (error) => {
    const reason = describeRedisError(error);
    if (reason === lastError) return;
    lastError = reason;
    log('warn', 'worker.error', { reason });
  });
  worker.on('completed', () => {
    lastError = undefined;
  });
  worker.on('failed', (job, error) => {
    const unrecoverable = error instanceof UnrecoverableError;
    const final = unrecoverable || !job || job.attemptsMade >= (job.opts.attempts ?? 1);
    const monitorId = monitorIdSchema.safeParse((job?.data as { monitorId?: unknown } | undefined)?.monitorId).data;
    log(final ? 'error' : 'warn', final ? 'job.failed' : 'job.retrying', {
      jobId: job?.id,
      monitorId,
      attemptsMade: job?.attemptsMade,
      // Only messages written in this code are passed on.
      reason: unrecoverable || error instanceof JobError ? error.message : error.name,
    });
  });
  worker.on('stalled', (jobId) => log('warn', 'job.stalled', { jobId }));

  return {
    worker,
    queue,
    reconciler,
    get activeJobs() {
      return activeJobs;
    },

    start(): void {
      // After Redis was away, repair schedules at once instead of at the next cycle.
      producer.on('ready', reconciler.trigger);
      worker.run().catch((error: unknown) => log('error', 'worker.crashed', { reason: describeRedisError(error) }));
      reconciler.start();
    },

    /**
     * Takes no new jobs and gives running ones `timeoutMs` to finish. What does not finish is run
     * again later by BullMQ (it becomes "stalled").
     */
    async stop(timeoutMs: number): Promise<{ abandonedJobs: number }> {
      producer.off('ready', reconciler.trigger);
      await reconciler.stop();

      const deadline = Date.now() + timeoutMs;
      const timeLeft = () => Date.now() < deadline;
      const redisReady = () => consumer.status === 'ready';
      // Without Redis, a plain close() never returns, even once Redis is back, and it cannot be
      // forced afterwards. So wait for the running checks here, then close without waiting.
      while (!redisReady() && activeJobs > 0 && timeLeft()) await sleep(50);

      let closed = false;
      worker
        .close(!redisReady())
        .catch((error: unknown) => log('warn', 'worker.close_failed', { reason: describeRedisError(error) }))
        .finally(() => {
          closed = true;
        });
      // Redis can also go away during this wait: stop waiting once no check is running.
      while (!closed && timeLeft() && !(activeJobs === 0 && !redisReady())) await sleep(50);

      await queue.close();
      return { abandonedJobs: activeJobs };
    },
  };
}
