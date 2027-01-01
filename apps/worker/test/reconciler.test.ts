import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { loadWorkerConfig, WorkerConfigError } from '../src/config.js';
import { createReconciler, type SchedulerQueue } from '../src/reconciler.js';

/** A stand-in for the queue that records writes. `states` answers getJobState by job id. */
function fakeQueue() {
  const schedulers = new Map<string, any>();
  const states = new Map<string, string>();
  const writes: string[] = [];
  let failFor: string | undefined;
  const queue = {
    getJobSchedulersCount: async () => schedulers.size,
    getJobSchedulers: async (start: number, end: number) => [...schedulers.values()].slice(start, end + 1),
    getJobScheduler: async (id: string) => schedulers.get(id),
    getJobState: async (id: string) => states.get(id) ?? 'unknown',
    async upsertJobScheduler(id: string, { every }: { every: number }, template: { name: string; data: unknown }) {
      if (id === failFor) throw Object.assign(new Error('x'), { code: 'ECONNRESET' });
      writes.push(`upsert ${id} ${every}`);
      schedulers.set(id, { key: id, name: template.name, every, next: Date.now() + every, template });
    },
    async removeJobScheduler(id: string) {
      writes.push(`remove ${id}`);
      return schedulers.delete(id);
    },
  } as unknown as SchedulerQueue;
  return { queue, schedulers, states, writes, fail: (id: string) => (failFor = id) };
}

function setup(monitors: { id: string; intervalSeconds: number }[] = [], options: { ready?: () => boolean } = {}) {
  const fake = fakeQueue();
  const events: { event: string; fields: Record<string, unknown> }[] = [];
  const state = { monitors, reads: 0 };
  const reconciler = createReconciler({
    queue: fake.queue,
    listActiveMonitors: async () => {
      state.reads += 1;
      return state.monitors;
    },
    isRedisReady: options.ready ?? (() => true),
    log: (_level, event, fields = {}) => events.push({ event, fields }),
    intervalMs: 20,
    operationTimeoutMs: 200,
  });
  return { reconciler, state, events, ...fake };
}

const none = { created: 0, rescheduled: 0, repaired: 0, removed: 0, failed: 0 };

describe('reconciliation', () => {
  it('creates one schedule per active monitor, and running again changes nothing', async () => {
    const { reconciler, writes } = setup([
      { id: 'a', intervalSeconds: 60 },
      { id: 'b', intervalSeconds: 300 },
    ]);
    assert.deepEqual(await reconciler.reconcileOnce(), { ...none, active: 2, created: 2 });
    assert.deepEqual(writes, ['upsert monitor-a 60000', 'upsert monitor-b 300000']);

    for (let i = 0; i < 3; i++) assert.deepEqual(await reconciler.reconcileOnce(), { ...none, active: 2 });
    assert.equal(writes.length, 2);
  });

  it('removes and re-creates a schedule whose interval changed', async () => {
    const { reconciler, state, writes, schedulers } = setup([{ id: 'a', intervalSeconds: 3600 }]);
    await reconciler.reconcileOnce();
    state.monitors = [{ id: 'a', intervalSeconds: 60 }];
    writes.length = 0;

    assert.deepEqual(await reconciler.reconcileOnce(), { ...none, active: 1, rescheduled: 1 });
    assert.deepEqual(writes, ['remove monitor-a', 'upsert monitor-a 60000']);
    assert.equal(schedulers.size, 1);
  });

  it('re-creates a schedule carrying an offset left over from a longer interval', async () => {
    const { reconciler, schedulers } = setup([{ id: 'a', intervalSeconds: 60 }]);
    await reconciler.reconcileOnce();
    schedulers.get('monitor-a').offset = 2_516_555;
    assert.equal((await reconciler.reconcileOnce()).rescheduled, 1);
  });

  it('removes the schedules of monitors that are paused or deleted, and leaves foreign ones alone', async () => {
    const { reconciler, state, schedulers } = setup([
      { id: 'a', intervalSeconds: 60 },
      { id: 'b', intervalSeconds: 60 },
    ]);
    schedulers.set('cleanup-job', { key: 'cleanup-job', every: 1000 });
    await reconciler.reconcileOnce();
    state.monitors = [{ id: 'b', intervalSeconds: 60 }];

    assert.deepEqual(await reconciler.reconcileOnce(), { ...none, active: 1, removed: 1 });
    assert.deepEqual([...schedulers.keys()].sort(), ['cleanup-job', 'monitor-b']);
  });

  it('repairs a schedule that has no next run, but not one that is merely waiting its turn', async () => {
    const { reconciler, schedulers, states } = setup([{ id: 'a', intervalSeconds: 60 }]);
    await reconciler.reconcileOnce();
    const overdue = Date.now() - 1000;
    schedulers.get('monitor-a').next = overdue;

    for (const state of ['waiting', 'active', 'delayed']) {
      states.set(`repeat:monitor-a:${overdue}`, state);
      assert.equal((await reconciler.reconcileOnce()).repaired, 0, state);
    }
    states.set(`repeat:monitor-a:${overdue}`, 'completed');
    assert.equal((await reconciler.reconcileOnce()).repaired, 1);
    assert.ok(schedulers.get('monitor-a').next > Date.now());
  });

  it('keeps intervals that did not come through the API within bounds', async () => {
    const { reconciler, writes } = setup([
      { id: 'a', intervalSeconds: 0 },
      { id: 'b', intervalSeconds: 10_000_000 },
    ]);
    await reconciler.reconcileOnce();
    assert.deepEqual(writes, ['upsert monitor-a 60000', 'upsert monitor-b 86400000']);
  });

  it('carries on past one monitor that fails and reports it', async () => {
    const { reconciler, fail, events } = setup([
      { id: 'a', intervalSeconds: 60 },
      { id: 'b', intervalSeconds: 60 },
    ]);
    fail('monitor-a');
    assert.deepEqual(await reconciler.reconcileOnce(), { ...none, active: 2, created: 1, failed: 1 });
    assert.deepEqual(events, [{ event: 'reconcile.step_failed', fields: { monitorId: 'a', reason: 'ECONNRESET' } }]);
  });

  it('does nothing while Redis is away, retries at its normal pace and recovers', async () => {
    let ready = false;
    const { reconciler, state, events, writes } = setup([{ id: 'a', intervalSeconds: 60 }], { ready: () => ready });
    reconciler.start();
    await sleep(110);
    assert.equal(state.reads, 0);
    assert.deepEqual(writes, []);
    const failures = events.filter((e) => e.event === 'reconcile.failed');
    assert.ok(failures.length >= 2 && failures.length <= 8, `one attempt per interval, got ${failures.length}`);
    assert.equal(failures[0]!.fields.reason, 'REDIS_NOT_CONNECTED');

    ready = true;
    await sleep(60);
    await reconciler.stop();
    assert.deepEqual(writes, ['upsert monitor-a 60000']);
    assert.equal(events.filter((e) => e.event === 'reconcile.completed').length, 1, 'quiet when nothing changes');
  });

  it('never overlaps runs, however often it is triggered, and stop() waits for the current one', async () => {
    let active = 0;
    let most = 0;
    let runs = 0;
    const reconciler = createReconciler({
      queue: fakeQueue().queue,
      listActiveMonitors: async () => {
        most = Math.max(most, ++active);
        await sleep(30);
        active -= 1;
        runs += 1;
        return [];
      },
      isRedisReady: () => true,
      log: () => undefined,
      intervalMs: 10_000,
    });
    reconciler.start();
    for (let i = 0; i < 10; i++) reconciler.trigger();
    await sleep(100);
    assert.equal(most, 1);
    assert.equal(runs, 2, 'the triggers during a run are served by one further run');

    reconciler.trigger();
    await sleep(5);
    await reconciler.stop();
    assert.equal(active, 0);
    reconciler.trigger();
    await sleep(50);
    assert.equal(runs, 3, 'nothing runs after stop()');
  });

  it('gives up on a Redis command that does not answer', async () => {
    const { queue } = fakeQueue();
    const reconciler = createReconciler({
      queue: { ...queue, getJobSchedulersCount: () => new Promise<number>(() => undefined) },
      listActiveMonitors: async () => [],
      isRedisReady: () => true,
      log: () => undefined,
      intervalMs: 10_000,
      operationTimeoutMs: 100,
    });
    await assert.rejects(reconciler.reconcileOnce(), (error: any) => error.code === 'TIMEOUT');
  });
});

describe('worker settings', () => {
  it('have safe defaults and bounds', () => {
    assert.deepEqual(loadWorkerConfig({}), { concurrency: 5, reconcileIntervalMs: 30_000, shutdownTimeoutMs: 30_000 });
    assert.deepEqual(
      loadWorkerConfig({ WORKER_CONCURRENCY: '20', RECONCILE_INTERVAL_SECONDS: '5', SHUTDOWN_TIMEOUT_SECONDS: '1' }),
      { concurrency: 20, reconcileIntervalMs: 5_000, shutdownTimeoutMs: 1_000 },
    );
    for (const env of [
      { WORKER_CONCURRENCY: '0' },
      { WORKER_CONCURRENCY: '101' },
      { WORKER_CONCURRENCY: 'many' },
      { RECONCILE_INTERVAL_SECONDS: '1' },
      { SHUTDOWN_TIMEOUT_SECONDS: '' },
    ]) {
      assert.throws(() => loadWorkerConfig(env), WorkerConfigError, JSON.stringify(env));
    }
  });
});
