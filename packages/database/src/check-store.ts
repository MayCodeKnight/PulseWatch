import { MonitorMissingError, type CheckStore, type HealthCheckResult } from '@pulsewatch/health-engine';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';

/**
 * The Prisma implementation of the engine's `CheckStore` (it can be passed wherever one is
 * expected): one finished check, one INSERT.
 *
 * No transaction is needed, and none is ever open while a check is talking to the network.
 */

const FOREIGN_KEY_VIOLATION = 'P2003';

/** `duplicate`: a row with this id already exists, so nothing was written. */
export type SaveOutcome = 'saved' | 'duplicate';

export interface PrismaCheckStore extends CheckStore {
  /**
   * Pass an `id` derived from the unit of work (a queue job) to make saving idempotent: the
   * primary key then allows that work to leave one row, however often it is retried.
   */
  save(result: HealthCheckResult, options?: { id?: string }): Promise<SaveOutcome>;
}

export function createPrismaCheckStore(db: Pick<PrismaClient, 'check'>): PrismaCheckStore {
  return {
    async save(result, { id } = {}) {
      try {
        const { count } = await db.check.createMany({
          // Listed one by one, so that only these columns can ever be written.
          data: [
            {
              ...(id !== undefined && { id }),
              monitorId: result.monitorId,
              checkedAt: result.checkedAt,
              statusCode: result.statusCode,
              latencyMs: result.latencyMs,
              success: result.success,
              errorType: result.errorType,
              errorMessage: result.errorMessage,
            },
          ],
          // ON CONFLICT DO NOTHING: the only unique column is the id.
          skipDuplicates: true,
        });
        return count === 0 ? 'duplicate' : 'saved';
      } catch (error) {
        // The only foreign key is monitorId: the monitor was deleted while it was being checked.
        if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === FOREIGN_KEY_VIOLATION) {
          throw new MonitorMissingError();
        }
        throw error;
      }
    },
  };
}
