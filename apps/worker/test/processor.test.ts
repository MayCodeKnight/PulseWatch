import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { UnrecoverableError } from 'bullmq';
import { MonitorMissingError, type HealthCheckEngine, type HealthCheckResult } from '@pulsewatch/health-engine';
import { HEALTH_CHECK_JOB } from '@pulsewatch/queue';
import type { LogLevel } from '../src/log.js';
import type { MonitorForCheck } from '../src/monitors.js';
import { checkIdFor, createHealthCheckProcessor, JobError, type HealthCheckJob } from '../src/processor.js';

const monitor: MonitorForCheck = {
  id: 'monitor1',
  url: 'https://example.test/health',
  timeoutMs: 5_000,
  expectedStatus: 200,
  isActive: true,
};

const resultOf = (overrides: Partial<HealthCheckResult> = {}): HealthCheckResult => ({
  monitorId: 'monitor1',
  checkedAt: new Date('2030-01-01T00:00:00.000Z'),
  statusCode: 200,
  latencyMs: 12,
  success: true,
  errorType: null,
  errorMessage: null,
  ...overrides,
});

interface Setup {
  stored?: MonitorForCheck | null;
  result?: HealthCheckResult;
  /** Errors thrown by successive save() calls; after that saving works. */
  saveErrors?: unknown[];
  readError?: unknown;
}

function setup({ stored = monitor, result = resultOf(), saveErrors = [], readError }: Setup = {}) {
  const checked: unknown[] = [];
  const saved: { result: HealthCheckResult; id?: string }[] = [];
  const events: { level: LogLevel; event: string; fields: Record<string, unknown> }[] = [];
  const rows = new Set<string>();

  const engine: HealthCheckEngine = {
    async check(target) {
      checked.push(target);
      return result;
    },
  };
  const process = createHealthCheckProcessor({
    monitors: {
      async findForCheck() {
        if (readError) throw readError;
        return stored;
      },
    },
    engine,
    checks: {
      async save(value, { id } = {}) {
        const failure = saveErrors.shift();
        if (failure) throw failure;
        saved.push({ result: value, id });
        if (rows.has(id!)) return 'duplicate';
        rows.add(id!);
        return 'saved';
      },
    },
    log: (level, event, fields = {}) => events.push({ level, event, fields }),
    redisTimeoutMs: 100,
  });
  return { process, checked, saved, events, rows };
}

function fakeJob(overrides: Partial<HealthCheckJob> = {}) {
  const job = {
    id: 'repeat:monitor-monitor1:1000',
    name: HEALTH_CHECK_JOB,
    data: { monitorId: 'monitor1' } as unknown,
    timestamp: 1000,
    attemptsMade: 0,
    opts: { attempts: 3 },
    async updateData(data: unknown) {
      job.data = data;
    },
    ...overrides,
  };
  return job;
}

describe('job payload validation', () => {
  it('rejects anything but a well-formed health-check job, without retrying or touching anything', async () => {
    const bad: Partial<HealthCheckJob>[] = [
      { data: undefined },
      { data: null },
      { data: 'monitor1' },
      { data: {} },
      { data: { monitorId: 'a b' } },
      { data: { monitorId: 'monitor1', url: 'http://169.254.169.254/' } },
      { data: { monitorId: 'monitor1', expectedStatus: 500 } },
      { data: { monitorId: 'monitor1', pendingResult: { success: true } } },
      { data: { monitorId: 'monitor1', pendingResult: { ...resultOf({ monitorId: 'other' }), checkedAt: '2030-01-01T00:00:00.000Z' } } },
      { name: 'something-else' },
    ];
    for (const overrides of bad) {
      const { process, checked, saved, events } = setup();
      await assert.rejects(process(fakeJob(overrides)), UnrecoverableError, JSON.stringify(overrides));
      assert.deepEqual([checked, saved], [[], []]);
      assert.doesNotMatch(JSON.stringify(events), /169\.254|something-else/, 'the payload is not echoed');
    }
  });
});

describe('running a check', () => {
  it('checks the monitor as it is stored now and saves the result under an id from the job', async () => {
    const { process, checked, saved, events } = setup();
    const job = fakeJob();

    assert.deepEqual(await process(job), { outcome: 'saved', success: true, errorType: null });
    assert.deepEqual(checked, [monitor]);
    assert.deepEqual(saved, [{ result: resultOf(), id: checkIdFor(job) }]);
    assert.deepEqual(
      events.map((e) => e.event),
      ['check.started', 'check.completed'],
    );
    assert.deepEqual(job.data, { monitorId: 'monitor1' }, 'no result is put into Redis when saving works');
  });

  it('skips a deleted monitor and an inactive one without any request', async () => {
    for (const [stored, reason] of [
      [null, 'monitor-not-found'],
      [{ ...monitor, isActive: false }, 'monitor-inactive'],
    ] as const) {
      const { process, checked, saved } = setup({ stored });
      assert.deepEqual(await process(fakeJob()), { outcome: 'skipped', reason });
      assert.deepEqual([checked, saved], [[], []]);
    }
  });

  for (const [errorType, statusCode] of [
    ['HTTP_STATUS', 503],
    ['TIMEOUT', null],
    ['CONNECTION_REFUSED', null],
    ['DNS_FAILURE', null],
    ['BLOCKED_DESTINATION', null],
    ['TLS_ERROR', null],
  ] as const) {
    it(`saves a ${errorType} result and completes the job: a failing target is not a failing job`, async () => {
      const result = resultOf({ success: false, errorType, statusCode, errorMessage: 'x' });
      const { process, saved } = setup({ result });
      assert.deepEqual(await process(fakeJob()), { outcome: 'saved', success: false, errorType });
      assert.equal(saved[0]!.result, result);
    });
  }

  it('retries an internal error and records it only on the last attempt', async () => {
    const result = resultOf({ success: false, errorType: 'INTERNAL_ERROR', statusCode: null });
    const early = setup({ result });
    await assert.rejects(early.process(fakeJob({ attemptsMade: 0 })), JobError);
    assert.deepEqual(early.saved, []);

    const last = setup({ result });
    assert.deepEqual(await last.process(fakeJob({ attemptsMade: 2 })), {
      outcome: 'saved',
      success: false,
      errorType: 'INTERNAL_ERROR',
    });
  });

  it('turns a failed monitor lookup into a retry, without leaking the driver message', async () => {
    const readError = Object.assign(new Error('connect ECONNREFUSED 10.1.2.3:5432'), { code: 'ECONNREFUSED' });
    const { process, checked } = setup({ readError });
    await assert.rejects(process(fakeJob()), (error: Error) => {
      assert.ok(error instanceof JobError);
      assert.equal(error.message, 'could not read the monitor (ECONNREFUSED)');
      return true;
    });
    assert.deepEqual(checked, []);
  });
});

describe('saving a result', () => {
  const databaseDown = () => Object.assign(new Error('Can not reach db at 10.1.2.3:5432'), { code: 'P2010' });

  it('keeps the result in the job, and a retry saves it without repeating the request', async () => {
    const result = resultOf({ success: false, errorType: 'HTTP_STATUS', statusCode: 500, errorMessage: 'x' });
    const { process, checked, saved, events } = setup({ result, saveErrors: [databaseDown()] });
    const job = fakeJob();

    await assert.rejects(process(job), (error: Error) => error.message === 'could not save the check result (P2010)');
    assert.deepEqual(job.data, {
      monitorId: 'monitor1',
      pendingResult: { ...result, checkedAt: '2030-01-01T00:00:00.000Z' },
    });
    assert.doesNotMatch(JSON.stringify(events), /10\.1\.2\.3/);

    const retry = fakeJob({ data: job.data, attemptsMade: 1 });
    assert.deepEqual(await process(retry), { outcome: 'saved', success: false, errorType: 'HTTP_STATUS' });
    assert.equal(checked.length, 1, 'one network request');
    assert.deepEqual(saved, [{ result, id: checkIdFor(job) }]);
  });

  it('still fails the job if Redis cannot keep the result either', async () => {
    const { process, events } = setup({ saveErrors: [databaseDown()] });
    const job = fakeJob({ updateData: () => new Promise<void>(() => undefined) });
    await assert.rejects(process(job), JobError);
    assert.ok(events.some((e) => e.event === 'check.result_not_retained' && e.fields.reason === 'TIMEOUT'));
  });

  it('logs the result itself when the last attempt fails', async () => {
    const { process, events } = setup({ saveErrors: [databaseDown()] });
    await assert.rejects(process(fakeJob({ attemptsMade: 2 })), JobError);
    const event = events.find((e) => e.event === 'check.persist_failed')!;
    assert.equal(event.level, 'error');
    assert.equal(event.fields.lastAttempt, true);
    assert.equal(event.fields.checkedAt, '2030-01-01T00:00:00.000Z');
  });

  it('completes the job when the monitor was deleted during the check', async () => {
    const { process } = setup({ saveErrors: [new MonitorMissingError()] });
    assert.deepEqual(await process(fakeJob()), { outcome: 'monitor-deleted' });
  });

  it('cannot create a second row when the same job is run again', async () => {
    const { process, rows } = setup();
    await process(fakeJob());
    assert.equal(((await process(fakeJob())) as { outcome: string }).outcome, 'duplicate');
    assert.equal(rows.size, 1);
  });

  it('derives different row ids for different runs, also when BullMQ reuses a job id', () => {
    const job = { id: '1', timestamp: 1000 };
    assert.equal(checkIdFor(job), checkIdFor({ ...job }));
    assert.notEqual(checkIdFor(job), checkIdFor({ id: '1', timestamp: 2000 }));
    assert.notEqual(checkIdFor(job), checkIdFor({ id: '2', timestamp: 1000 }));
    assert.match(checkIdFor(job), /^chk_[0-9a-f]{32}$/);
  });
});
