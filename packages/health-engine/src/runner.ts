import type { HealthCheckEngine } from './engine.js';
import type { HealthCheckResult, HealthCheckTarget } from './types.js';

/**
 * Where results are stored. The engine only knows this interface; the Prisma implementation lives
 * in @pulsewatch/database, and tests use an in-memory one.
 */
export interface CheckStore {
  /** Saves one result. Rejects with `MonitorMissingError` if the monitor no longer exists. */
  save(result: HealthCheckResult): Promise<unknown>;
}

/** The monitor was deleted while its check was running, so there is nothing to attach a result to. */
export class MonitorMissingError extends Error {
  override readonly name = 'MonitorMissingError';
}

/**
 * The check itself finished, but its result could not be saved (for example: database down).
 * Carries the result, so the caller can log it or try to save it again without repeating the check.
 */
export class CheckPersistenceError extends Error {
  override readonly name = 'CheckPersistenceError';

  constructor(
    readonly result: HealthCheckResult,
    options?: ErrorOptions,
  ) {
    super('The check result could not be saved', options);
  }
}

export interface CheckRun {
  readonly result: HealthCheckResult;
  /** false when the monitor was deleted in the meantime. */
  readonly stored: boolean;
}

export interface CheckRunner {
  /**
   * Runs one check and stores its result.
   * A failing TARGET is a normal, stored result. Only failing STORAGE rejects - that is an
   * infrastructure problem which the caller (a queue worker, later) has to know about.
   */
  run(target: HealthCheckTarget): Promise<CheckRun>;
}

export function createCheckRunner(deps: { engine: HealthCheckEngine; store: CheckStore }): CheckRunner {
  return {
    async run(target) {
      // Two separate steps: the network part can take many seconds and uses no database
      // connection; the database part is a single INSERT afterwards.
      const result = await deps.engine.check(target);
      try {
        await deps.store.save(result);
        return { result, stored: true };
      } catch (error) {
        if (error instanceof MonitorMissingError) return { result, stored: false };
        throw new CheckPersistenceError(result, { cause: error });
      }
    },
  };
}
