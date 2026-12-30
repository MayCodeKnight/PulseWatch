import { MonitorMissingError, type CheckStore } from '@pulsewatch/health-engine';
import { Prisma, type PrismaClient } from '../../../generated/prisma/client.js';

/**
 * The Prisma implementation of the engine's `CheckStore`: one finished check, one INSERT.
 * No transaction is needed, and none is ever open while a check is talking to the network.
 */

const FOREIGN_KEY_VIOLATION = 'P2003';

export function createPrismaCheckStore(db: Pick<PrismaClient, 'check'>): CheckStore {
  return {
    async save(result) {
      try {
        await db.check.create({
          // Listed one by one, so that only these columns can ever be written.
          data: {
            monitorId: result.monitorId,
            checkedAt: result.checkedAt,
            statusCode: result.statusCode,
            latencyMs: result.latencyMs,
            success: result.success,
            errorType: result.errorType,
            errorMessage: result.errorMessage,
          },
          select: { id: true },
        });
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
