import { AppError } from '../../lib/errors.js';
import { MONITOR_ID_PATTERN, decodeCursor, encodeCursor } from './monitor.cursor.js';
import {
  DEFAULT_PAGE_SIZE,
  type CreateMonitorInput,
  type ListMonitorsQuery,
  type UpdateMonitorInput,
} from './monitor.schemas.js';
import { OwnerNotFoundError, type Monitor, type MonitorStore } from './monitor.store.js';

/**
 * Monitor business logic. Like the auth service it knows nothing about Express or Prisma.
 *
 * OWNERSHIP RULE: every method takes `ownerId` first and passes it to the store, which
 * filters by it. `ownerId` must come from the verified token (`req.auth.userId`) - the
 * routes never take it from the body, query or URL.
 */

export interface MonitorPage {
  data: Monitor[];
  pagination: {
    /** The page size that was applied (the default if the client sent none). */
    limit: number;
    hasMore: boolean;
    /** Pass as `?cursor=` to get the next page; null on the last page. */
    nextCursor: string | null;
  };
}

/** Copies exactly the whitelisted fields, so a stray `userId` (or future column) can never slip out. */
function toPublicMonitor(monitor: Monitor): Monitor {
  return {
    id: monitor.id,
    name: monitor.name,
    url: monitor.url,
    intervalSeconds: monitor.intervalSeconds,
    timeoutMs: monitor.timeoutMs,
    expectedStatus: monitor.expectedStatus,
    isActive: monitor.isActive,
    createdAt: monitor.createdAt,
    updatedAt: monitor.updatedAt,
  };
}

/**
 * The ONE error for "no such monitor", used for ids that do not exist, ids that belong to
 * somebody else, and ids that are not even well-formed. Identical status, code, message and
 * headers, so a client can never use the response to find out that a monitor exists.
 */
const monitorNotFound = () => new AppError(404, 'MONITOR_NOT_FOUND', 'Monitor not found');

export type MonitorService = ReturnType<typeof createMonitorService>;

export function createMonitorService({ monitors }: { monitors: MonitorStore }) {
  /** Ids that cannot be real ids never reach the database (a NUL byte, for example, would make PostgreSQL error out). */
  const requireWellFormedId = (id: string) => {
    if (!MONITOR_ID_PATTERN.test(id)) throw monitorNotFound();
  };

  return {
    async create(ownerId: string, input: CreateMonitorInput): Promise<Monitor> {
      try {
        return toPublicMonitor(await monitors.create(ownerId, input));
      } catch (error) {
        if (error instanceof OwnerNotFoundError) {
          // The token is valid but its user is gone - same answer as GET /api/auth/me gives.
          throw new AppError(401, 'TOKEN_INVALID', 'The access token is not valid', {
            'WWW-Authenticate': 'Bearer error="invalid_token"',
          });
        }
        throw error; // unexpected: the error handler turns it into a generic 500
      }
    },

    async list(ownerId: string, query: ListMonitorsQuery): Promise<MonitorPage> {
      const limit = query.limit ?? DEFAULT_PAGE_SIZE;
      const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);

      // Ask for one row more than the page size: if it exists there is a next page, and we
      // know that without a second COUNT query. The extra row is not returned.
      const rows = await monitors.list(ownerId, { limit: limit + 1, after });
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];

      return {
        data: page.map(toPublicMonitor),
        pagination: {
          limit,
          hasMore,
          nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : null,
        },
      };
    },

    async get(ownerId: string, id: string): Promise<Monitor> {
      requireWellFormedId(id);
      const monitor = await monitors.findById(ownerId, id);
      if (!monitor) throw monitorNotFound();
      return toPublicMonitor(monitor);
    },

    async update(ownerId: string, id: string, patch: UpdateMonitorInput): Promise<Monitor> {
      requireWellFormedId(id);
      // A single atomic "update where id AND owner". No read-then-write: a concurrent delete
      // between the two steps could otherwise surface as a 500 or resurrect stale data.
      const monitor = await monitors.update(ownerId, id, patch);
      if (!monitor) throw monitorNotFound();
      return toPublicMonitor(monitor);
    },

    async remove(ownerId: string, id: string): Promise<void> {
      requireWellFormedId(id);
      const deleted = await monitors.remove(ownerId, id);
      if (!deleted) throw monitorNotFound();
    },
  };
}
