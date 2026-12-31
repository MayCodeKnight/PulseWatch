import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client.js';

/**
 * The one place a PrismaClient is constructed. Each process (API, worker) calls this once and
 * keeps the result: a client owns a connection pool. No connection is opened until the first query.
 */
export function createPrismaClient(databaseUrl: string | undefined): PrismaClient {
  if (!databaseUrl) {
    throw new Error('DATABASE_URL is not configured');
  }

  // `pg` lets the connection string override the settings below, which would drop the UTC
  // session without any sign of it. Refuse instead. (The message must not repeat the URL.)
  if (/[?&]options=/i.test(databaseUrl)) {
    throw new Error('DATABASE_URL must not set "options": it would replace the required UTC session setting');
  }

  const adapter = new PrismaPg({
    connectionString: databaseUrl,
    // The session must be UTC. The adapter (7.10.1) sends timestamps as UTC clock time without an
    // offset, and reads them back ignoring the offset. In any other session time zone, every stored
    // instant (createdAt, updatedAt, checkedAt) is silently off by the server's UTC offset.
    options: '-c TimeZone=UTC',
  });

  return new PrismaClient({ adapter });
}
