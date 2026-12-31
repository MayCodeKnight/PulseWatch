import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { describe, it, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  closeRedisConnection,
  createRedisConnection,
  DEFAULT_REDIS_URL,
  describeRedisError,
  loadRedisConfig,
  pingRedis,
  RedisConfigError,
  type RedisRole,
} from '../src/redis.js';
import { closedPort } from './helpers.js';

describe('Redis settings', () => {
  it('defaults to the local Redis of infra/compose.yaml', () => {
    assert.equal(DEFAULT_REDIS_URL, 'redis://127.0.0.1:6379');
    for (const env of [{}, { REDIS_URL: '' }, { REDIS_URL: '   ' }]) {
      assert.deepEqual(loadRedisConfig(env), { url: DEFAULT_REDIS_URL, address: DEFAULT_REDIS_URL });
    }
  });

  it('keeps credentials and query options out of the loggable address', () => {
    const url = 'rediss://app:hunter2%2F%40@cache.internal:6380/3?family=4';
    assert.deepEqual(loadRedisConfig({ REDIS_URL: url }), { url, address: 'rediss://cache.internal:6380/3' });
  });

  it('rejects unusable values without repeating them', () => {
    const unusable = [
      'not a url with hunter2',
      'localhost:6379',
      'http://user:hunter2@localhost:6379',
      'redis://',
      'redis://user:hunter2@localhost:6379/name',
      // An unencoded slash in the password: host and path now hold parts of it.
      'redis://user:12/hunter2@localhost:6379',
    ];
    for (const REDIS_URL of unusable) {
      assert.throws(
        () => loadRedisConfig({ REDIS_URL }),
        (error: Error) => error instanceof RedisConfigError && !/hunter2/.test(`${error.message}${error.stack}`),
        REDIS_URL,
      );
    }
  });
});

describe('describeRedisError', () => {
  it('uses the code, never the message or the command', () => {
    assert.equal(describeRedisError(Object.assign(new Error('connect hunter2'), { code: 'ECONNREFUSED' })), 'ECONNREFUSED');
    const reply = Object.assign(new Error('WRONGPASS invalid username-password pair'), {
      name: 'ReplyError',
      command: { name: 'auth', args: ['hunter2'] },
    });
    assert.equal(describeRedisError(reply), 'Redis replied WRONGPASS');
    assert.equal(describeRedisError(new Error('something with hunter2')), 'Error');
    assert.equal(describeRedisError(undefined), 'unknown error');
  });
});

function connect(t: TestContext, url: string, role: RedisRole = 'producer') {
  const lines: string[] = [];
  const client = createRedisConnection(loadRedisConfig({ REDIS_URL: url }), {
    role,
    name: 'test',
    log: (line) => lines.push(line),
  });
  t.after(() => closeRedisConnection(client));
  return { client, lines };
}

describe('Redis connection', () => {
  it('a producer fails a command at once while Redis is away', async (t) => {
    const { client } = connect(t, `redis://127.0.0.1:${await closedPort()}`);
    const started = performance.now();
    await assert.rejects(client.ping());
    assert.ok(performance.now() - started < 1000);
  });

  it('a consumer is configured the way BullMQ workers require', async (t) => {
    const { client } = connect(t, `redis://127.0.0.1:${await closedPort()}`, 'consumer');
    assert.equal(client.options.maxRetriesPerRequest, null);
  });

  it('reports an outage once, however often it retries, and stops when closed', async (t) => {
    const port = await closedPort();
    const { client, lines } = connect(t, `redis://127.0.0.1:${port}`);
    let attempts = 0;
    client.on('reconnecting', () => attempts++);
    await sleep(700);

    assert.ok(attempts >= 2, `expected several reconnect attempts, got ${attempts}`);
    assert.deepEqual(lines, [`[redis] test: cannot use redis://127.0.0.1:${port} (ECONNREFUSED); retrying`]);

    await closeRedisConnection(client);
    const after = attempts;
    await sleep(400);
    assert.equal(attempts, after, 'no retries after closing');
    assert.equal(lines.length, 1);
  });

  it('never logs credentials when Redis rejects them', async (t) => {
    // A stand-in server that answers every command with the reply Redis gives for a wrong password.
    const server = net.createServer((socket) => {
      socket.on('data', (data) => {
        const commands = data.toString().match(/^\*\d+\r$/gm)?.length ?? 0;
        socket.write('-WRONGPASS invalid username-password pair or user is disabled.\r\n'.repeat(commands));
      });
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const printed: string[] = [];
    for (const method of ['log', 'warn', 'error'] as const) {
      t.mock.method(console, method, (...args: unknown[]) => printed.push(args.map(String).join(' ')));
    }

    const { port } = server.address() as AddressInfo;
    const { client, lines } = connect(t, `redis://app:hunter2@127.0.0.1:${port}`);
    await assert.rejects(pingRedis(client, 800), (error: Error) => !error.message.includes('hunter2'));
    await closeRedisConnection(client);

    assert.match(lines.join('\n'), /Redis replied WRONGPASS/);
    assert.doesNotMatch([...lines, ...printed].join('\n'), /hunter2/);
  });

  it('pingRedis gives up after its timeout or first failure', async (t) => {
    const { client } = connect(t, `redis://127.0.0.1:${await closedPort()}`, 'consumer');
    const started = performance.now();
    await assert.rejects(pingRedis(client, 500), /Redis did not answer PING \(ECONNREFUSED\)/);
    assert.ok(performance.now() - started < 1500);
    assert.equal(client.listenerCount('ready'), 1, 'only the logging listener remains');
  });
});
