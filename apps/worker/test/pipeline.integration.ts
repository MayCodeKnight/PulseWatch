/**
 * The whole path with a real PostgreSQL, Redis, engine and HTTP server. It works only on a user it
 * creates itself, sees only that user's monitors, and deletes the user (and so its monitors and
 * checks) afterwards.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { after, before, describe, it } from 'node:test';
import { parse } from 'dotenv';
import { createPrismaCheckStore, createPrismaClient, type PrismaCheckStore, type PrismaClient } from '@pulsewatch/database';
import {
  createHealthCheckEngine,
  MonitorMissingError,
  publicAddressPolicy,
  type AddressPolicy,
  type HealthCheckResult,
} from '@pulsewatch/health-engine';
import { HEALTH_CHECK_JOB } from '@pulsewatch/queue';
import { createMonitorSource } from '../src/monitors.js';
import { deleteKeys, eventually, startWorker, testPrefix } from './helpers/redis.js';

/** The environment, else the worker's or the API's .env. Read only; the value is never printed. */
function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  for (const file of ['../.env', '../../api/.env']) {
    const path = new URL(file, import.meta.url);
    const value = existsSync(path) ? parse(readFileSync(path)).DATABASE_URL : undefined;
    if (value) return value;
  }
  throw new Error('set DATABASE_URL to run the integration tests');
}

/** The production policy, plus this machine's loopback address where the test server is. */
const loopbackAllowed: AddressPolicy = (address) =>
  address === '127.0.0.1' ? { allowed: true } : publicAddressPolicy(address);

const listen = (server: net.Server) =>
  new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));

describe('monitoring pipeline with real PostgreSQL and Redis', () => {
  const prefix = testPrefix();
  const requests: string[] = [];
  let db: PrismaClient;
  let server: http.Server;
  let userId: string;
  let worker: ReturnType<typeof startWorker>;
  let store: PrismaCheckStore;
  const ids: Record<string, string> = {};
  /** Names of monitors whose next save fails, as if the database were briefly away. */
  const failNextSave = new Set<string>();

  const checksOf = (name: string) => db.check.findMany({ where: { monitorId: ids[name] } });
  const requestsTo = (path: string) => requests.filter((url) => url === path).length;

  before(async () => {
    db = createPrismaClient(databaseUrl());
    server = http.createServer((request, response) => {
      requests.push(request.url!);
      if (request.url === '/slow') return;
      response.writeHead(request.url === '/boom' ? 500 : 200).end();
    });
    const port = await listen(server);
    const unused = net.createServer();
    const closedPort = await listen(unused);
    await new Promise((resolve) => unused.close(resolve));

    const user = await db.user.create({
      data: { email: `it-worker-${randomBytes(8).toString('hex')}@example.invalid`, passwordHash: 'not-a-password' },
    });
    userId = user.id;
    const monitors = {
      ok: { url: `http://127.0.0.1:${port}/ok` },
      boom: { url: `http://127.0.0.1:${port}/boom` },
      slow: { url: `http://127.0.0.1:${port}/slow`, timeoutMs: 1000 },
      retried: { url: `http://127.0.0.1:${port}/retried` },
      refused: { url: `http://127.0.0.1:${closedPort}/` },
      private: { url: 'http://10.0.0.1/' },
      paused: { url: `http://127.0.0.1:${port}/paused`, isActive: false },
    };
    for (const [name, data] of Object.entries(monitors)) {
      const created = await db.monitor.create({ data: { userId, name, intervalSeconds: 3600, ...data } });
      ids[name] = created.id;
    }

    store = createPrismaCheckStore(db);
    worker = startWorker({
      prefix,
      monitors: createMonitorSource(db, { scope: { userId }, batchSize: 2 }),
      engine: createHealthCheckEngine({ addressPolicy: loopbackAllowed }),
      checks: {
        async save(result, options) {
          const name = Object.keys(ids).find((key) => ids[key] === result.monitorId)!;
          if (failNextSave.delete(name)) throw Object.assign(new Error('unavailable'), { code: 'P1001' });
          return store.save(result, options);
        },
      },
      reconcileIntervalMs: 300,
    });
    failNextSave.add('retried');
  });

  after(async () => {
    await worker?.close();
    server?.closeAllConnections();
    server?.close();
    if (userId) await db.user.delete({ where: { id: userId } });
    await db?.$disconnect();
    await deleteKeys(prefix);
  });

  it('stores one result for every active monitor, whatever its target does', async () => {
    const expected = {
      ok: [true, 200, null],
      boom: [false, 500, 'HTTP_STATUS'],
      slow: [false, null, 'TIMEOUT'],
      refused: [false, null, 'CONNECTION_REFUSED'],
      private: [false, null, 'BLOCKED_DESTINATION'],
    } as const;
    await eventually(
      async () => (await db.check.count({ where: { monitor: { userId } } })) >= Object.keys(expected).length,
      15_000,
      'five results',
    );
    for (const [name, [success, statusCode, errorType]] of Object.entries(expected)) {
      const rows = await checksOf(name);
      assert.equal(rows.length, 1, name);
      const [row] = rows;
      assert.deepEqual([row!.success, row!.statusCode, row!.errorType], [success, statusCode, errorType], name);
      assert.ok(Math.abs(Date.now() - row!.checkedAt.getTime()) < 60_000, 'stored as UTC');
    }
    assert.equal((await checksOf('paused')).length, 0);
    assert.equal(requestsTo('/paused'), 0);
    // A failing target is a result, not a failed job.
    assert.equal(await worker.runtime.queue.getFailedCount(), 0);
    assert.equal(await worker.runtime.queue.getJobSchedulersCount(), 6);
  });

  it('saves after a database failure without requesting the target again', async () => {
    await eventually(async () => (await checksOf('retried')).length === 1, 20_000, 'the retried save');
    assert.equal(requestsTo('/retried'), 1);
    assert.ok(worker.events.some((e) => e.event === 'check.persist_failed' && e.fields.lastAttempt === false));
    assert.ok(worker.events.some((e) => e.event === 'check.resumed' && e.fields.monitorId === ids.retried));
  });

  it('completes jobs for deleted and paused monitors without a request, and fails invalid ones once', async () => {
    const { queue } = worker.runtime;
    const before = requests.length;
    const deleted = await queue.add(HEALTH_CHECK_JOB, { monitorId: 'doesnotexist' });
    const paused = await queue.add(HEALTH_CHECK_JOB, { monitorId: ids.paused! });
    const invalid = await queue.add(HEALTH_CHECK_JOB, { monitorId: ids.ok!, url: 'http://10.0.0.1/' } as never, {
      attempts: 6,
    });

    await eventually(async () => (await invalid.getState()) === 'failed');
    await eventually(async () => (await deleted.getState()) === 'completed' && (await paused.getState()) === 'completed');
    assert.equal((await queue.getJob(invalid.id!))!.attemptsMade, 1);
    assert.equal(requests.length, before);
    assert.equal((await checksOf('paused')).length, 0);
  });

  it('writes a result once however often it is saved, and reports a vanished monitor', async () => {
    const result: HealthCheckResult = {
      monitorId: ids.paused!,
      checkedAt: new Date(),
      statusCode: 200,
      latencyMs: 1,
      success: true,
      errorType: null,
      errorMessage: null,
    };
    const id = `chk_it_${randomBytes(12).toString('hex')}`;
    assert.equal(await store.save(result, { id }), 'saved');
    assert.equal(await store.save(result, { id }), 'duplicate');
    assert.deepEqual(await Promise.all([store.save(result, { id }), store.save(result, { id })]), ['duplicate', 'duplicate']);
    assert.equal((await checksOf('paused')).length, 1);
    await assert.rejects(store.save({ ...result, monitorId: 'doesnotexist' }), MonitorMissingError);
  });

  it('follows the database when a monitor is paused, changed or deleted', async () => {
    const { queue } = worker.runtime;
    await db.monitor.update({ where: { id: ids.ok }, data: { isActive: false } });
    await db.monitor.update({ where: { id: ids.boom }, data: { intervalSeconds: 120 } });
    await db.monitor.delete({ where: { id: ids.slow } });

    await eventually(async () => (await queue.getJobSchedulersCount()) === 4, 5_000, 'two schedules removed');
    assert.equal(await queue.getJobScheduler(`monitor-${ids.ok}`), undefined);
    assert.equal(await queue.getJobScheduler(`monitor-${ids.slow}`), undefined);
    await eventually(async () => (await queue.getJobScheduler(`monitor-${ids.boom}`))?.every === 120_000);
    await eventually(async () => (await checksOf('boom')).length === 2, 5_000, 'a check under the new interval');
  });

  it('bounds how long a database operation can take', async () => {
    const limited = createPrismaClient(databaseUrl(), { connectionTimeoutMs: 1000, queryTimeoutMs: 500 });
    const startedAt = Date.now();
    await assert.rejects(Promise.resolve(limited.$executeRaw`SELECT pg_sleep(10)`));
    assert.ok(Date.now() - startedAt < 4_000);
    await limited.$disconnect();

    // A server that accepts the connection and then says nothing.
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => sockets.push(socket));
    const port = await listen(silent);
    const stuck = createPrismaClient(`postgresql://u:p@127.0.0.1:${port}/db`, {
      connectionTimeoutMs: 1000,
      queryTimeoutMs: 500,
    });
    const before = Date.now();
    await assert.rejects(Promise.resolve(stuck.$queryRaw`SELECT 1`));
    assert.ok(Date.now() - before < 5_000);
    for (const socket of sockets) socket.destroy();
    silent.close();
    await stuck.$disconnect();
  });
});
