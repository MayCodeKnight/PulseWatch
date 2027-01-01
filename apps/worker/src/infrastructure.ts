import { createPrismaClient, type PrismaClient } from '@pulsewatch/database';
import { closeRedisConnection, createRedisConnection, loadRedisConfig, pingRedis } from '@pulsewatch/queue';
import { describeError, withTimeout } from './util.js';

export const STARTUP_TIMEOUT_MS = 10_000;
/** A job must never wait on the database for longer than this: it would occupy a worker slot. */
export const DATABASE_TIMEOUTS = { connectionTimeoutMs: 5_000, queryTimeoutMs: 8_000 };

/** The worker's own database client and Redis connections. Nothing is shared with the API process. */
export function createInfrastructure(env: NodeJS.ProcessEnv = process.env, log?: (message: string) => void) {
  // Settings are validated before anything opens a socket.
  const redisConfig = loadRedisConfig(env);
  const database = createPrismaClient(env.DATABASE_URL, DATABASE_TIMEOUTS);
  const consumer = createRedisConnection(redisConfig, { role: 'consumer', name: 'pulsewatch-worker', log });
  const producer = createRedisConnection(redisConfig, { role: 'producer', name: 'pulsewatch-scheduler', log });

  return {
    database,
    consumer,
    producer,

    /** Rejects, naming what is unreachable, unless both PostgreSQL and Redis answer in time. */
    async verify(timeoutMs = STARTUP_TIMEOUT_MS): Promise<void> {
      const results = await Promise.allSettled([
        pingDatabase(database, timeoutMs),
        pingRedis(consumer, timeoutMs),
        pingRedis(producer, timeoutMs),
      ]);
      // Both Redis connections go to the same server: one message is enough.
      const problems = [results[0], results[1].status === 'rejected' ? results[1] : results[2]].flatMap((result) =>
        result.status === 'rejected' ? [result.reason.message] : [],
      );
      if (problems.length > 0) throw new Error(problems.join('; '));
    },

    async close(): Promise<void> {
      await Promise.allSettled([
        closeRedisConnection(producer),
        closeRedisConnection(consumer),
        database.$disconnect(),
      ]);
    },
  };
}

async function pingDatabase(database: PrismaClient, timeoutMs: number): Promise<void> {
  try {
    await withTimeout(Promise.resolve(database.$queryRaw`SELECT 1`), timeoutMs);
  } catch (error) {
    // Only the category or code: driver messages can repeat connection details.
    throw new Error(`PostgreSQL did not answer (${describeError(error)})`);
  }
}
