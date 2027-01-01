/** Scheduling and execution against a real Redis. Monitors, checks and storage are in memory. */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaCheckStore } from '@pulsewatch/database';
import type { HealthCheckEngine, HealthCheckResult } from '@pulsewatch/health-engine';
import { createRedisConnection, loadRedisConfig } from '@pulsewatch/queue';
import type { MonitorSource } from '../src/monitors.js';
import { createRelay, deleteKeys, eventually, REDIS_URL, startWorker, testPrefix } from './helpers/redis.js';

/** An in-memory stand-in for PostgreSQL and for the network. */
function world(intervals: Record<string, number>) {
  const monitors = new Map(Object.entries(intervals));
  const runs: { id: string; at: number }[] = [];
  const saved: HealthCheckResult[] = [];
  let running = 0;
  const state = {
    monitors,
    runs,
    saved,
    mostAtOnce: 0,
    /** What one check does before it answers. */
    work: async (): Promise<void> => undefined,
    runsOf: (id: string) => runs.filter((run) => run.id === id).length,
    source: {
      async findForCheck(id) {
        if (!monitors.has(id)) return null;
        return { id, url: 'https://example.test/', timeoutMs: 1000, expectedStatus: 200, isActive: true };
      },
      async listActive() {
        return [...monitors].map(([id, intervalSeconds]) => ({ id, intervalSeconds }));
      },
    } satisfies MonitorSource,
    engine: {
      async check({ id }) {
        runs.push({ id, at: Date.now() });
        state.mostAtOnce = Math.max(state.mostAtOnce, ++running);
        await state.work();
        running -= 1;
        return {
          monitorId: id,
          checkedAt: new Date(),
          statusCode: 200,
          latencyMs: 1,
          success: true,
          errorType: null,
          errorMessage: null,
        };
      },
    } satisfies HealthCheckEngine,
    store: {
      async save(result) {
        saved.push(result);
        return 'saved';
      },
    } satisfies PrismaCheckStore,
  };
  return state;
}

describe('scheduling and execution with a real Redis', () => {
  let prefix: string;
  let cleanups: (() => Promise<unknown>)[];

  beforeEach(() => {
    prefix = testPrefix();
    cleanups = [];
  });
  afterEach(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup();
    await deleteKeys(prefix);
  });

  function start(w: ReturnType<typeof world>, options: Partial<Parameters<typeof startWorker>[0]> = {}) {
    const worker = startWorker({ prefix, monitors: w.source, engine: w.engine, checks: w.store, ...options });
    cleanups.push(() => worker.close());
    return worker;
  }

  const schedulerIds = async (worker: ReturnType<typeof start>) =>
    (await worker.runtime.queue.getJobSchedulers(0, -1, true)).map((s) => s.key).sort();

  it('runs a new monitor at once, then once per interval, however often it reconciles', async () => {
    const w = world({ a: 2 });
    const worker = start(w, { reconcileIntervalMs: 100 });

    await eventually(() => w.runs.length >= 1, 2_000, 'the first check');
    await sleep(500);
    assert.equal(w.runs.length, 1, 'reconciling again does not run it again');
    await sleep(4_600);
    assert.ok(w.runs.length >= 3 && w.runs.length <= 4, `about one run per 2 s, got ${w.runs.length}`);
    assert.deepEqual(await schedulerIds(worker), ['monitor-a']);
    assert.equal(await worker.runtime.queue.getDelayedCount(), 1);
  });

  it('applies a changed interval, and leaves no trace of the old one after downtime', async () => {
    const w = world({ a: 3600 });
    const first = start(w);
    await eventually(() => w.runs.length === 1);

    w.monitors.set('a', 2);
    await eventually(async () => (await first.runtime.queue.getJobScheduler('monitor-a'))?.every === 2000);
    await eventually(() => w.runs.length === 2, 3_000, 'a run under the new interval');
    const scheduler = await first.runtime.queue.getJobScheduler('monitor-a');
    assert.ok((scheduler!.offset ?? 0) < 2000, `stale offset ${scheduler!.offset}`);
    assert.deepEqual(await schedulerIds(first), ['monitor-a']);

    // The worker is away for three intervals.
    await first.close();
    await sleep(6_500);
    const before = w.runs.length;
    start(w);
    await sleep(500);
    assert.equal(w.runs.length - before, 1, 'one fresh check, not one per missed interval');
    await eventually(() => w.runs.length - before >= 2, 3_000, 'the next regular run');
  });

  it('stops checking a paused or deleted monitor and resumes it at once when reactivated', async () => {
    const w = world({ a: 2, b: 3600 });
    const worker = start(w);
    await eventually(() => w.runs.length === 2);

    w.monitors.delete('a');
    await eventually(async () => (await schedulerIds(worker)).join() === 'monitor-b', 3_000, 'removal');
    const runs = w.runsOf('a');
    await sleep(2_500);
    assert.equal(w.runsOf('a'), runs);
    assert.equal(await worker.runtime.queue.getDelayedCount(), 1, 'the pending run is gone too');

    w.monitors.set('a', 3600);
    await eventually(() => w.runsOf('a') === runs + 1, 3_000, 'the check after reactivation');
  });

  it('rebuilds schedules after Redis lost its data, and removes obsolete ones', async () => {
    const w = world({ a: 3600, b: 3600 });
    const worker = start(w);
    await eventually(() => w.runs.length === 2);

    await deleteKeys(prefix);
    await worker.runtime.queue.upsertJobScheduler(
      'monitor-gone' as 'run-health-check',
      { every: 3_600_000 },
      { name: 'run-health-check', data: { monitorId: 'gone' } },
    );
    await eventually(async () => (await schedulerIds(worker)).join() === 'monitor-a,monitor-b', 5_000, 'repair');
    await eventually(() => w.runsOf('a') === 2 && w.runsOf('b') === 2, 5_000, 'fresh checks');
    assert.equal(w.runsOf('gone'), 0);
  });

  it('repairs a schedule whose next run disappeared', async () => {
    const w = world({ a: 2 });
    const worker = start(w);
    await eventually(() => w.runs.length === 1 && w.saved.length === 1);

    // What is left when BullMQ cannot create the next run: a scheduler with no job.
    const redis = createRedisConnection(loadRedisConfig({ REDIS_URL }), { role: 'consumer', name: 'it-break' });
    cleanups.push(async () => redis.disconnect());
    const key = `${prefix}:health-checks`;
    const [pending] = await redis.zrange(`${key}:delayed`, '0', '-1');
    assert.ok(pending, 'a next run was scheduled');
    await redis.zrem(`${key}:delayed`, pending);
    await redis.del(`${key}:${pending}`);

    await eventually(() => w.runs.length >= 2, 8_000, 'checks resume');
    assert.ok(worker.events.some((e) => e.event === 'reconcile.completed' && e.fields.repaired === 1));
  });

  it('never runs more checks at once than its concurrency', async () => {
    const w = world({ a: 3600, b: 3600, c: 3600, d: 3600, e: 3600, f: 3600 });
    w.work = () => sleep(200);
    start(w, { concurrency: 2 });
    await eventually(() => w.saved.length === 6);
    assert.equal(w.mostAtOnce, 2);
  });

  it('lets a running check finish and be saved before it stops, and takes no new one', async () => {
    const w = world({ a: 1 });
    w.work = () => sleep(1_500);
    const worker = start(w);
    await eventually(() => w.runs.length === 1);

    assert.deepEqual(await worker.stop(10_000), { abandonedJobs: 0 });
    assert.equal(w.saved.length, 1);
    await sleep(1_500);
    assert.equal(w.runs.length, 1);
  });

  it('does not wait longer than its timeout for a check that hangs', async () => {
    const w = world({ a: 3600 });
    let release!: () => void;
    w.work = () => new Promise<void>((resolve) => (release = resolve));
    const worker = start(w);
    await eventually(() => w.runs.length === 1);

    const startedAt = Date.now();
    assert.deepEqual(await worker.stop(500), { abandonedJobs: 1 });
    assert.ok(Date.now() - startedAt < 2_000);
    release();
  });

  it('starts while Redis is unreachable, and schedules and checks once it is back', async () => {
    const relay = await createRelay();
    cleanups.push(() => relay.close());
    relay.cut();
    const w = world({ a: 3600 });
    const worker = start(w, { redisUrl: relay.url, reconcileIntervalMs: 500 });
    cleanups.push(async () => relay.restore());

    await eventually(() => worker.events.some((e) => e.event === 'reconcile.failed'));
    await sleep(2_000);
    assert.equal(w.runs.length, 0);
    const warnings = worker.events.filter((e) => e.event === 'reconcile.failed').length;
    assert.ok(warnings <= 6, `no retry storm: ${warnings} failures in about 2 s`);

    relay.restore();
    await eventually(() => w.saved.length === 1, 15_000, 'the first check after Redis came back');
  });

  it('survives an outage while running and resumes without replaying missed checks', async () => {
    const relay = await createRelay();
    cleanups.push(() => relay.close());
    const w = world({ a: 1 });
    const worker = start(w, { redisUrl: relay.url });
    cleanups.push(async () => relay.restore());
    await eventually(() => w.runs.length >= 2);

    relay.cut();
    await sleep(5_000);
    const during = w.runs.length;
    relay.restore();
    await eventually(() => w.runs.length > during, 15_000, 'checks resume');
    await sleep(300);
    assert.ok(w.runs.length - during <= 2, `no backlog: ${w.runs.length - during} runs right after the outage`);
    assert.deepEqual(await schedulerIds(worker), ['monitor-a']);
  });

  for (const [when, everConnected] of [
    ['was never reachable', false],
    ['was lost while idle', true],
  ] as const) {
    it(`stops promptly when Redis ${when}`, async () => {
      const relay = await createRelay();
      cleanups.push(() => relay.close());
      if (!everConnected) relay.cut();
      const w = world(everConnected ? { a: 3600 } : {});
      const worker = start(w, { redisUrl: relay.url });
      cleanups.push(async () => relay.restore());
      if (everConnected) await eventually(() => w.saved.length === 1);
      relay.cut();
      await sleep(500);

      const startedAt = Date.now();
      assert.deepEqual(await worker.stop(10_000), { abandonedJobs: 0 });
      assert.ok(Date.now() - startedAt < 3_000, `took ${Date.now() - startedAt} ms`);
    });
  }

  it('saves a running check before stopping when Redis is lost meanwhile', async () => {
    const relay = await createRelay();
    cleanups.push(() => relay.close());
    const w = world({ a: 3600 });
    w.work = () => sleep(1_000);
    const worker = start(w, { redisUrl: relay.url });
    cleanups.push(async () => relay.restore());
    await eventually(() => w.runs.length === 1);
    relay.cut();

    assert.deepEqual(await worker.stop(10_000), { abandonedJobs: 0 });
    assert.equal(w.saved.length, 1);
  });
});
