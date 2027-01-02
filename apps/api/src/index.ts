import 'dotenv/config';

import {
  closeRedisConnection,
  createHealthCheckQueue,
  createRedisConnection,
  loadRedisConfig,
  RedisConfigError,
} from '@pulsewatch/queue';
import { createApp } from './app.js';
import { ConfigError, loadConfig } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { createPrismaUserStore } from './modules/auth/user.repository.js';
import { createPrismaMetricsStore } from './modules/metrics/metrics.repository.js';
import { createPrismaMonitorStore } from './modules/monitors/monitor.repository.js';

const port = Number(process.env.PORT ?? 4000);
const SHUTDOWN_TIMEOUT_MS = 10_000;

// Fail closed: without valid security configuration (e.g. JWT_SECRET) the server must not start.
let config;
let redisConfig;
try {
  config = loadConfig();
  redisConfig = loadRedisConfig();
} catch (error) {
  if (error instanceof ConfigError || error instanceof RedisConfigError) {
    console.error(error.message);
    console.error('See apps/api/.env.example for the required environment variables.');
    process.exit(1);
  }
  throw error;
}

// The API's side of the job queue. Nothing is enqueued yet. The connection is not awaited:
// a Redis outage must not take down endpoints that do not need Redis.
const redis = createRedisConnection(redisConfig, { role: 'producer', name: 'pulsewatch-api' });
const healthCheckQueue = createHealthCheckQueue(redis);

const app = createApp({
  config,
  users: createPrismaUserStore(prisma),
  monitors: createPrismaMonitorStore(prisma),
  metrics: createPrismaMetricsStore(prisma),
  checkDatabase: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },
});

const server = app.listen(port, (error) => {
  // Express passes listen errors here. Without this exit, the Redis connection would keep a
  // process alive that serves nothing.
  if (error) {
    console.error(`PulseWatch API cannot listen on port ${port} (${(error as NodeJS.ErrnoException).code})`);
    process.exit(1);
  }
  console.log(`PulseWatch API listening on http://localhost:${port}`);
});

async function stop(): Promise<void> {
  // Backstop: if something does not close, end the process anyway.
  setTimeout(() => process.exit(1), SHUTDOWN_TIMEOUT_MS).unref();
  // Requests in progress finish before the things they use are closed.
  await new Promise((resolve) => server.close(resolve));
  await healthCheckQueue.close();
  await closeRedisConnection(redis);
  await prisma.$disconnect();
}

// `once`: a second Ctrl+C ends the process immediately.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.log(`PulseWatch API stopping (${signal})`);
    void stop();
  });
}
