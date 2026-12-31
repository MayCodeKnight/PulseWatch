/**
 * Needs a running Redis (REDIS_URL, default redis://127.0.0.1:6379), so it is not part of
 * `npm test`. Run with: npm run test:integration -w packages/queue
 *
 * It writes only under its own random key prefix and removes that again.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net, { type AddressInfo, type Socket } from 'node:net';
import { describe, it } from 'node:test';
import { Worker } from 'bullmq';
import {
  closeRedisConnection,
  createHealthCheckQueue,
  createRedisConnection,
  HEALTH_CHECK_JOB,
  HEALTH_CHECK_QUEUE,
  loadRedisConfig,
  pingRedis,
  type HealthCheckJobData,
} from '../src/index.js';

const config = loadRedisConfig();
const quiet = () => undefined;

describe('health-check queue on a real Redis', () => {
  it('carries a job from a producer connection to a consumer connection', { timeout: 20_000 }, async () => {
    const prefix = `pulsewatch-test-${randomUUID()}`;
    const producer = createRedisConnection(config, { role: 'producer', name: 'test-producer', log: quiet });
    const consumer = createRedisConnection(config, { role: 'consumer', name: 'test-consumer', log: quiet });
    await Promise.all([pingRedis(producer, 5000), pingRedis(consumer, 5000)]);

    const queue = createHealthCheckQueue(producer, { prefix });
    let deliver!: (job: { name: string; data: HealthCheckJobData }) => void;
    const delivered = new Promise<{ name: string; data: HealthCheckJobData }>((resolve) => (deliver = resolve));
    // A stand-in consumer, for this test only. The application's worker does not consume yet.
    const worker = new Worker<HealthCheckJobData>(
      HEALTH_CHECK_QUEUE,
      async (job) => deliver({ name: job.name, data: job.data }),
      { connection: consumer, prefix },
    );

    try {
      await queue.add(HEALTH_CHECK_JOB, { monitorId: 'monitor-1' });
      assert.deepEqual(await delivered, { name: HEALTH_CHECK_JOB, data: { monitorId: 'monitor-1' } });
    } finally {
      await worker.close();
      await queue.obliterate({ force: true });
      await queue.close();
      assert.deepEqual(await producer.keys(`${prefix}:*`), [], 'the test leaves nothing behind');
      await Promise.all([closeRedisConnection(producer), closeRedisConnection(consumer)]);
    }
  });

  it('lets a producer fail fast when Redis goes away', { timeout: 20_000 }, async () => {
    // A relay in front of Redis stands in for an outage without stopping the real server.
    const target = new URL(config.url);
    const sockets = new Set<Socket>();
    const relay = net.createServer((client) => {
      const upstream = net.connect(Number(target.port || 6379), target.hostname);
      for (const socket of [client, upstream]) {
        sockets.add(socket);
        socket.on('error', quiet);
      }
      client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
    const throughRelay = new URL(config.url);
    throughRelay.host = `127.0.0.1:${(relay.address() as AddressInfo).port}`;

    const prefix = `pulsewatch-test-${randomUUID()}`;
    const producer = createRedisConnection(loadRedisConfig({ REDIS_URL: throughRelay.href }), {
      role: 'producer',
      name: 'test-producer',
      log: quiet,
    });
    await pingRedis(producer, 5000);
    const queue = createHealthCheckQueue(producer, { prefix, log: quiet });

    try {
      await queue.add(HEALTH_CHECK_JOB, { monitorId: 'before-the-outage' });
      await queue.obliterate({ force: true });

      relay.close();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 100));

      const started = performance.now();
      await assert.rejects(queue.add(HEALTH_CHECK_JOB, { monitorId: 'during-the-outage' }));
      assert.ok(performance.now() - started < 2000, 'add() must not wait for Redis to come back');
    } finally {
      await queue.close();
      await closeRedisConnection(producer);
    }
  });
});
