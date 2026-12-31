import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import {
  closeRedisConnection,
  createHealthCheckQueue,
  createRedisConnection,
  HEALTH_CHECK_JOB,
  HEALTH_CHECK_QUEUE,
  loadRedisConfig,
  QUEUE_PREFIX,
} from '../src/index.js';
import { closedPort } from './helpers.js';

describe('health-check queue definitions', () => {
  it('have fixed names, which producer and consumer must share', () => {
    assert.deepEqual(
      { QUEUE_PREFIX, HEALTH_CHECK_QUEUE, HEALTH_CHECK_JOB },
      { QUEUE_PREFIX: 'pulsewatch', HEALTH_CHECK_QUEUE: 'health-checks', HEALTH_CHECK_JOB: 'run-health-check' },
    );
  });

  it('create a queue with bounded job retention that closes even if Redis never answered', async () => {
    const connection = createRedisConnection(loadRedisConfig({ REDIS_URL: `redis://127.0.0.1:${await closedPort()}` }), {
      role: 'producer',
      name: 'test',
      log: () => undefined,
    });
    const logged: string[] = [];
    const queue = createHealthCheckQueue(connection, { log: (line) => logged.push(line) });

    assert.equal(queue.name, 'health-checks');
    assert.equal(queue.opts.prefix, 'pulsewatch');
    assert.deepEqual(queue.opts.defaultJobOptions, {
      removeOnComplete: { count: 1000 },
      removeOnFail: { count: 5000 },
    });

    await queue.close();
    await closeRedisConnection(connection);
    assert.deepEqual(logged, [], 'connection errors are reported by the connection, not a second time');
  });

  it('stay independent of Express, Prisma and the health engine', () => {
    const source = new URL('../src/', import.meta.url);
    for (const file of readdirSync(source)) {
      const imports = [...readFileSync(new URL(file, source), 'utf8').matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
      for (const specifier of imports) {
        assert.match(specifier, /^(bullmq|ioredis|node:.*|\.\/.*)$/, `${file} imports ${specifier}`);
      }
    }
    const { dependencies } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.deepEqual(Object.keys(dependencies), ['bullmq', 'ioredis']);
  });
});
