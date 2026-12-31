import { createPrismaClient, type PrismaClient } from '@pulsewatch/database';
import { closeRedisConnection, createRedisConnection, loadRedisConfig, pingRedis } from '@pulsewatch/queue';

export const STARTUP_TIMEOUT_MS = 10_000;

/** The worker's own database client and Redis connection. Nothing is shared with the API process. */
export function createInfrastructure(env: NodeJS.ProcessEnv = process.env, log?: (message: string) => void) {
  // Settings are validated before anything opens a socket.
  const redisConfig = loadRedisConfig(env);
  const database = createPrismaClient(env.DATABASE_URL);
  const redis = createRedisConnection(redisConfig, { role: 'consumer', name: 'pulsewatch-worker', log });

  return {
    database,
    redis,

    /** Rejects, naming what is unreachable, unless both PostgreSQL and Redis answer in time. */
    async verify(timeoutMs = STARTUP_TIMEOUT_MS): Promise<void> {
      const results = await Promise.allSettled([pingDatabase(database, timeoutMs), pingRedis(redis, timeoutMs)]);
      const problems = results.flatMap((result) => (result.status === 'rejected' ? [result.reason.message] : []));
      if (problems.length > 0) throw new Error(problems.join('; '));
    },

    async close(): Promise<void> {
      await Promise.allSettled([closeRedisConnection(redis), database.$disconnect()]);
    },
  };
}

async function pingDatabase(database: PrismaClient, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      database.$queryRaw`SELECT 1`,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject({ code: 'TIMEOUT' }), timeoutMs);
      }),
    ]);
  } catch (error) {
    // Only the category or code: driver messages can repeat connection details.
    const { code, name, meta } = error as {
      code?: string;
      name?: string;
      meta?: { driverAdapterError?: { cause?: { kind?: string } } };
    };
    const reason = meta?.driverAdapterError?.cause?.kind ?? code ?? name ?? 'unknown error';
    throw new Error(`PostgreSQL did not answer (${reason})`);
  } finally {
    clearTimeout(timer);
  }
}
