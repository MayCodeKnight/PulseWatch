import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CheckPersistenceError,
  createCheckRunner,
  MonitorMissingError,
  type CheckStore,
  type HealthCheckResult,
} from '../src/index.js';
import { createLabEngine, target } from './helpers/engine.js';
import { startHttpServer } from './helpers/servers.js';

function memoryStore(failFor: Record<string, Error> = {}) {
  const saved: HealthCheckResult[] = [];
  const store: CheckStore = {
    async save(result) {
      const failure = failFor[result.monitorId];
      if (failure) throw failure;
      saved.push(result);
    },
  };
  return { store, saved };
}

const unreachable = (id: string) => target('http://10.0.0.1/', { id });

describe('running a check and storing the result', () => {
  it('stores exactly one result per execution, successful or not', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const { store, saved } = memoryStore();
    const runner = createCheckRunner({ engine: createLabEngine(), store });

    const good = await runner.run(target(`http://127.0.0.1:${server.port}/`, { id: 'good' }));
    const bad = await runner.run(unreachable('bad'));

    assert.equal(good.stored, true);
    assert.equal(bad.stored, true);
    assert.deepEqual(saved, [good.result, bad.result]);
    assert.equal(saved[1]!.errorType, 'BLOCKED_DESTINATION');
  });

  it('treats a monitor that was deleted meanwhile as nothing to store, not as an error', async () => {
    const { store, saved } = memoryStore({ gone: new MonitorMissingError() });
    const run = await createCheckRunner({ engine: createLabEngine(), store }).run(unreachable('gone'));
    assert.equal(run.stored, false);
    assert.equal(saved.length, 0);
  });

  it('reports a storage failure to the caller, together with the result', async () => {
    const databaseDown = new Error('connection terminated');
    const { store } = memoryStore({ 'monitor-1': databaseDown });
    const runner = createCheckRunner({ engine: createLabEngine(), store });

    await assert.rejects(runner.run(unreachable('monitor-1')), (error: unknown) => {
      assert.ok(error instanceof CheckPersistenceError);
      assert.equal(error.cause, databaseDown);
      assert.equal(error.result.errorType, 'BLOCKED_DESTINATION');
      return true;
    });
  });

  it('keeps one failing save away from the other checks', async () => {
    const { store, saved } = memoryStore({ b: new Error('disk full') });
    const runner = createCheckRunner({ engine: createLabEngine(), store });
    const outcomes = await Promise.allSettled(['a', 'b', 'c', 'd'].map((id) => runner.run(unreachable(id))));

    assert.deepEqual(outcomes.map((o) => o.status), ['fulfilled', 'rejected', 'fulfilled', 'fulfilled']);
    assert.deepEqual(saved.map((r) => r.monitorId).sort(), ['a', 'c', 'd']);
  });
});
