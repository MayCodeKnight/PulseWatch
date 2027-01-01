/** Real-Redis test support. Every test uses its own key prefix and deletes only that. */
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaCheckStore } from '@pulsewatch/database';
import type { HealthCheckEngine } from '@pulsewatch/health-engine';
import { closeRedisConnection, createRedisConnection, loadRedisConfig } from '@pulsewatch/queue';
import { createWorkerRuntime } from '../../src/runtime.js';
import type { MonitorSource } from '../../src/monitors.js';

export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

export const testPrefix = () => `pw-it-${randomBytes(6).toString('hex')}`;

export async function eventually(condition: () => unknown, timeoutMs = 10_000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await sleep(25);
  }
}

export async function deleteKeys(prefix: string): Promise<void> {
  const redis = createRedisConnection(loadRedisConfig({ REDIS_URL }), { role: 'consumer', name: 'it-cleanup' });
  const keys = await redis.keys(`${prefix}:*`);
  if (keys.length > 0) await redis.del(...keys);
  await closeRedisConnection(redis);
}

/** A TCP relay to Redis that can be cut, to make Redis unreachable for one worker only. */
export async function createRelay() {
  const target = new URL(REDIS_URL);
  const sockets = new Set<net.Socket>();
  let open = true;

  const server = net.createServer((client) => {
    if (!open) return void client.destroy();
    const upstream = net.connect(Number(target.port || 6379), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.on('close', () => sockets.delete(socket));
    }
    client.pipe(upstream).pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `redis://127.0.0.1:${(server.address() as net.AddressInfo).port}`,
    cut() {
      open = false;
      for (const socket of sockets) socket.destroy();
    },
    restore() {
      open = true;
    },
    async close() {
      this.cut();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export function startWorker(options: {
  prefix: string;
  monitors: MonitorSource;
  engine: HealthCheckEngine;
  checks: PrismaCheckStore;
  redisUrl?: string;
  concurrency?: number;
  reconcileIntervalMs?: number;
}) {
  const config = loadRedisConfig({ REDIS_URL: options.redisUrl ?? REDIS_URL });
  const consumer = createRedisConnection(config, { role: 'consumer', name: 'it-consumer' });
  const producer = createRedisConnection(config, { role: 'producer', name: 'it-producer' });
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const runtime = createWorkerRuntime({
    consumer,
    producer,
    monitors: options.monitors,
    checks: options.checks,
    engine: options.engine,
    log: (_level, event, fields = {}) => events.push({ event, fields }),
    concurrency: options.concurrency ?? 5,
    reconcileIntervalMs: options.reconcileIntervalMs ?? 200,
    prefix: options.prefix,
    // Real monitors run at most once a minute; tests cannot wait that long.
    minIntervalSeconds: 1,
  });
  runtime.start();

  let stopped: Promise<{ abandonedJobs: number }> | undefined;
  const stop = (timeoutMs = 2_000) => (stopped ??= runtime.stop(timeoutMs));
  return {
    runtime,
    events,
    stop,
    /** Stops and releases everything. Redis must be reachable, or BullMQ cannot finish closing. */
    async close() {
      await stop();
      await runtime.worker.close();
      await Promise.all([closeRedisConnection(consumer), closeRedisConnection(producer)]);
    },
  };
}
