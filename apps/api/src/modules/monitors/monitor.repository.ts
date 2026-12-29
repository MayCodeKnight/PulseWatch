import { Prisma, type PrismaClient } from '../../../generated/prisma/client.js';
import { OwnerNotFoundError, type MonitorPatch, type MonitorStore, type NewMonitor } from './monitor.store.js';

/**
 * The Prisma implementation of `MonitorStore` - the only place in the monitors module
 * that talks to the database.
 */

/**
 * Exactly the columns that are returned to clients. `userId` is not one of them, and an
 * explicit list means a column added later is not exposed by accident.
 */
const monitorSelect = {
  id: true,
  name: true,
  url: true,
  intervalSeconds: true,
  timeoutMs: true,
  expectedStatus: true,
  isActive: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Prisma error codes used below. */
const RECORD_NOT_FOUND = 'P2025'; // "an operation failed because it depends on a record that was not found"
const FOREIGN_KEY_VIOLATION = 'P2003';

const hasCode = (error: unknown, code: string) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === code;

/**
 * Copy only the fields a client may set. Writing `data` from an allow-list (instead of passing
 * the caller's object through) means that even a caller's bug cannot make this layer write
 * `userId`, `id` or a timestamp. `undefined` means "use the column default" (create) or
 * "leave unchanged" (update).
 */
function createData(data: NewMonitor) {
  return {
    name: data.name,
    url: data.url,
    intervalSeconds: data.intervalSeconds,
    timeoutMs: data.timeoutMs,
    expectedStatus: data.expectedStatus,
  };
}

function updateData(patch: MonitorPatch) {
  return {
    name: patch.name,
    url: patch.url,
    intervalSeconds: patch.intervalSeconds,
    timeoutMs: patch.timeoutMs,
    expectedStatus: patch.expectedStatus,
    isActive: patch.isActive,
  };
}

export function createPrismaMonitorStore(db: Pick<PrismaClient, 'monitor'>): MonitorStore {
  return {
    async create(ownerId, data) {
      try {
        // Omitted optional fields are `undefined`, which Prisma leaves to the column defaults
        // (300 s / 10 000 ms / 200 / active).
        return await db.monitor.create({
          data: { userId: ownerId, ...createData(data) },
          select: monitorSelect,
        });
      } catch (error) {
        if (hasCode(error, FOREIGN_KEY_VIOLATION)) throw new OwnerNotFoundError();
        throw error;
      }
    },

    list: (ownerId, { limit, after }) =>
      db.monitor.findMany({
        where: {
          userId: ownerId,
          // Keyset ("seek") pagination: rows strictly after the cursor row in (createdAt DESC, id DESC) order.
          ...(after && {
            OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }],
          }),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit,
        select: monitorSelect,
      }),

    // findFirst (not findUnique) because the filter is "id AND userId", and only `id` is unique.
    findById: (ownerId, id) => db.monitor.findFirst({ where: { id, userId: ownerId }, select: monitorSelect }),

    async update(ownerId, id, patch) {
      try {
        // One SQL statement: UPDATE ... WHERE id = $1 AND "userId" = $2 RETURNING ...
        // If the row does not exist, is someone else's, or was deleted a moment ago, Prisma
        // throws P2025 - which we report as "not found" rather than as a server error.
        return await db.monitor.update({
          where: { id, userId: ownerId },
          data: updateData(patch),
          select: monitorSelect,
        });
      } catch (error) {
        if (hasCode(error, RECORD_NOT_FOUND)) return null;
        throw error;
      }
    },

    async remove(ownerId, id) {
      try {
        // DELETE ... WHERE id = $1 AND "userId" = $2. Checks and incidents of the monitor are
        // removed by the database's existing ON DELETE CASCADE rules - no manual deletes here.
        await db.monitor.delete({ where: { id, userId: ownerId }, select: { id: true } });
        return true;
      } catch (error) {
        if (hasCode(error, RECORD_NOT_FOUND)) return false;
        throw error;
      }
    },
  };
}
