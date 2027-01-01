import { z } from 'zod';

/** Settings of the worker itself. DATABASE_URL and REDIS_URL are read where the clients are built. */
export interface WorkerConfig {
  /** How many checks may run at once, which bounds the outbound requests of this process. */
  concurrency: number;
  /** How often the schedules in Redis are compared with the monitors in PostgreSQL. */
  reconcileIntervalMs: number;
  /** How long running checks may take to finish when the process is told to stop. */
  shutdownTimeoutMs: number;
}

/** The message names variables and rules, never values. */
export class WorkerConfigError extends Error {
  override readonly name = 'WorkerConfigError';
}

const wholeNumber = (fallback: number, min: number, max: number) =>
  z.coerce
    .number()
    .int('must be a whole number')
    .min(min, `must be at least ${min}`)
    .max(max, `must be at most ${max}`)
    .default(fallback);

const schema = z.object({
  WORKER_CONCURRENCY: wholeNumber(5, 1, 100),
  RECONCILE_INTERVAL_SECONDS: wholeNumber(30, 5, 3600),
  SHUTDOWN_TIMEOUT_SECONDS: wholeNumber(30, 1, 300),
});

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const result = schema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new WorkerConfigError(`Invalid configuration (${problems.join('; ')})`);
  }
  return {
    concurrency: result.data.WORKER_CONCURRENCY,
    reconcileIntervalMs: result.data.RECONCILE_INTERVAL_SECONDS * 1000,
    shutdownTimeoutMs: result.data.SHUTDOWN_TIMEOUT_SECONDS * 1000,
  };
}
