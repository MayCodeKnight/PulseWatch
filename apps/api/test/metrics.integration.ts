/**
 * The metrics SQL and endpoint against a real PostgreSQL. Everything happens under users created
 * here, which are deleted (with their monitors and checks) afterwards.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { after, before, describe, it } from 'node:test';
import { createPrismaCheckStore, createPrismaClient, Prisma, type PrismaClient } from '@pulsewatch/database';
import { CHECK_ERROR_TYPES, type CheckErrorType } from '@pulsewatch/health-engine';
import { parse } from 'dotenv';
import { createPrismaUserStore } from '../src/modules/auth/user.repository.js';
import { createPrismaMetricsStore } from '../src/modules/metrics/metrics.repository.js';
import type { MetricsQuery, MetricsStore } from '../src/modules/metrics/metrics.store.js';
import { createPrismaMonitorStore } from '../src/modules/monitors/monitor.repository.js';
import { startTestServer, type TestServer } from './helpers.js';

/** The environment, else the API's .env. Read only; the value is never printed. */
function databaseUrl(): string {
  if (process.env.DATABASE_URL) return process.env.DATABASE_URL;
  const path = new URL('../.env', import.meta.url);
  const value = existsSync(path) ? parse(readFileSync(path)).DATABASE_URL : undefined;
  if (value) return value;
  throw new Error('set DATABASE_URL to run the integration tests');
}

const DAY = 86_400_000;
const run = randomBytes(6).toString('hex');
const emails = [`it-metrics-a-${run}@example.invalid`, `it-metrics-b-${run}@example.invalid`];

describe('metrics with a real PostgreSQL', () => {
  let db: PrismaClient;
  let store: MetricsStore;
  let owner: string;
  let stranger: string;

  before(async () => {
    db = createPrismaClient(databaseUrl());
    store = createPrismaMetricsStore(db);
    [owner, stranger] = (await Promise.all(
      emails.map((email) => db.user.create({ data: { email, passwordHash: 'not-a-password' } })),
    ).then((users) => users.map((user) => user.id))) as [string, string];
  });

  after(async () => {
    await db?.user.deleteMany({ where: { email: { contains: run } } });
    await db?.$disconnect();
  });

  // Paused, so that a worker running on this database would leave these monitors alone.
  const monitor = async () =>
    (await db.monitor.create({ data: { userId: owner, name: 'it', url: 'https://it.invalid/', isActive: false } })).id;

  const TO = new Date('2030-03-10T12:00:00.000Z');
  const FROM = new Date(TO.getTime() - DAY);

  interface Row {
    at: number | Date;
    success?: boolean;
    latencyMs?: number | null;
    errorType?: string | null;
  }
  /** `at` is a Date, or an offset in milliseconds from FROM. */
  const insert = (monitorId: string, rows: Row[]) =>
    db.check.createMany({
      data: rows.map(({ at, success = true, latencyMs = 100, errorType = null }) => ({
        monitorId,
        checkedAt: at instanceof Date ? at : new Date(FROM.getTime() + at),
        success,
        latencyMs,
        errorType,
        errorMessage: success ? null : 'SECRET internal detail 10.0.0.7',
      })),
    });

  const read = (monitorId: string, query: Partial<MetricsQuery> = {}, ownerId = owner) =>
    store.read(ownerId, { monitorId, from: FROM, to: TO, assessment: null, ...query });

  it('uses a half-open window, exact to the millisecond, in UTC', async () => {
    const id = await monitor();
    await insert(id, [{ at: -1 }, { at: 0 }, { at: 1 }, { at: DAY - 1 }, { at: DAY }, { at: DAY + 1 }]);

    const { aggregates, latestCheckAt } = await read(id);
    assert.equal(aggregates.total, 3, 'from is inside, to is outside');
    assert.equal(latestCheckAt!.toISOString(), new Date(TO.getTime() - 1).toISOString());

    // The stored instant is the true one, not shifted by the server's time zone.
    const [row] = await db.$queryRaw<{ ms: number }[]>`
      SELECT (EXTRACT(EPOCH FROM "checkedAt") * 1000)::float8 AS ms FROM "Check"
      WHERE "monitorId" = ${id} ORDER BY "checkedAt" LIMIT 1`;
    assert.equal(Math.round(row!.ms), FROM.getTime() - 1);
  });

  it('counts downtime only for error types that say something about the endpoint', async () => {
    const id = await monitor();
    const failed: (string | null)[] = [...CHECK_ERROR_TYPES, 'SOMETHING_NEWER', null];
    await insert(id, [
      { at: 0 },
      ...failed.map((errorType, i) => ({ at: 1000 * (i + 1), success: false, errorType })),
    ]);
    const { aggregates } = await read(id);
    assert.deepEqual([aggregates.total, aggregates.successful, aggregates.failed], [15, 1, 8]);

    // One type at a time, so that two mistakes cannot cancel out.
    const down: CheckErrorType[] = [];
    for (const errorType of CHECK_ERROR_TYPES) {
      const own = await monitor();
      await insert(own, [{ at: 0, success: false, errorType }]);
      if ((await read(own)).aggregates.failed === 1) down.push(errorType);
    }
    assert.deepEqual(down, [
      'DNS_FAILURE',
      'CONNECTION_REFUSED',
      'CONNECTION_RESET',
      'NETWORK_UNREACHABLE',
      'TIMEOUT',
      'TLS_ERROR',
      'INVALID_RESPONSE',
      'HTTP_STATUS',
    ]);
  });

  it('computes latency over successful checks that have one, with interpolated percentiles', async () => {
    const id = await monitor();
    const values = Array.from({ length: 100 }, (_, i) => ((i * 37) % 100) + 1); // 1..100, shuffled
    await insert(id, [
      ...values.map((latencyMs, i) => ({ at: i * 1000, latencyMs })),
      { at: 200_000, latencyMs: null },
      { at: 201_000, success: false, errorType: 'HTTP_STATUS', latencyMs: 9999 },
      { at: -5000, latencyMs: 7777 },
    ]);
    const { latency, total } = (await read(id)).aggregates;
    assert.equal(total, 102);
    assert.deepEqual([latency.sampleCount, latency.min, latency.max, latency.average], [100, 1, 100, 50.5]);
    // percentile_cont: position 1 + p * (n - 1), interpolated between neighbours.
    for (const [actual, expected] of [[latency.p50, 50.5], [latency.p95, 95.05], [latency.p99, 99.01]] as const) {
      assert.ok(Math.abs(actual! - expected) < 1e-9, `${actual} instead of ${expected}`);
    }

    const one = await monitor();
    await insert(one, [{ at: 0, latencyMs: 42 }]);
    assert.deepEqual((await read(one)).aggregates.latency, {
      sampleCount: 1,
      average: 42,
      min: 42,
      max: 42,
      p50: 42,
      p95: 42,
      p99: 42,
    });
  });

  it('returns nulls for a window without samples, and still finds an older latest check', async () => {
    const id = await monitor();
    const none = { sampleCount: 0, average: null, min: null, max: null, p50: null, p95: null, p99: null };

    assert.deepEqual(await read(id), {
      aggregates: { total: 0, successful: 0, failed: 0, latency: none },
      latestCheckAt: null,
      spacing: null,
    });

    await insert(id, [{ at: -3 * DAY }]);
    const old = await read(id);
    assert.equal(old.aggregates.total, 0);
    assert.equal(old.latestCheckAt!.getTime(), FROM.getTime() - 3 * DAY);

    await insert(id, [{ at: 0, latencyMs: null }]);
    assert.deepEqual((await read(id)).aggregates.latency, none);
  });

  it('measures gaps, including before the first check and after the last', async () => {
    const id = await monitor();
    const assessed = new Date(TO.getTime() - 720_000); // the last 12 minutes
    const seconds = (s: number) => new Date(assessed.getTime() + s * 1000);
    await insert(id, [
      { at: seconds(-60) }, // before the assessed part
      ...[30, 90, 150, 600, 660].map((s) => ({ at: seconds(s) })),
    ]);
    const spacing = async (threshold: number) =>
      (await read(id, { assessment: { from: assessed, gapThresholdSeconds: threshold } })).spacing;

    assert.deepEqual(await spacing(90), { observed: 5, gapCount: 1, longestSeconds: 450 });
    // Exactly the threshold is not a gap.
    assert.equal((await spacing(450))!.gapCount, 0);
    assert.equal((await spacing(59))!.gapCount, 5, '60, 60, 450, 60 and the 60 s up to the end; not the first 30 s');

    const silent = await monitor();
    assert.deepEqual(
      (await read(silent, { assessment: { from: assessed, gapThresholdSeconds: 90 } })).spacing,
      { observed: 0, gapCount: 1, longestSeconds: 720 },
    );
  });

  it("returns nothing of one monitor under another, or to somebody else's id", async () => {
    const [mine, other] = [await monitor(), await monitor()];
    await insert(mine, [{ at: 0 }]);
    await insert(other, [{ at: 0 }, { at: 1 }]);
    assert.equal((await read(mine)).aggregates.total, 1);

    const foreign = await read(mine, { assessment: { from: FROM, gapThresholdSeconds: 90 } }, stranger);
    assert.equal(foreign.aggregates.total, 0);
    assert.equal(foreign.latestCheckAt, null);
    assert.equal(foreign.spacing!.observed, 0);
  });

  it('serves the endpoint end to end: register, create, record as the worker does, read', async () => {
    const server: TestServer = await startTestServer({
      store: createPrismaUserStore(db),
      monitors: createPrismaMonitorStore(db),
      metrics: store,
    });
    try {
      const alice = await server.loginAs(`it-metrics-http-a-${run}@example.invalid`);
      const bob = await server.loginAs(`it-metrics-http-b-${run}@example.invalid`);
      const auth = { authorization: `Bearer ${alice.token}` };
      const created = await server.postJson(
        '/api/monitors',
        { name: 'e2e', url: 'https://it.invalid/', intervalSeconds: 60 },
        auth,
      );
      const id = created.body.monitor.id as string;
      // As if created two days ago, so that the whole window can be assessed.
      await db.monitor.update({ where: { id }, data: { updatedAt: new Date(Date.now() - 2 * DAY), isActive: true } });

      const checks = createPrismaCheckStore(db);
      const save = (secondsAgo: number, errorType: CheckErrorType | null, latencyMs: number | null) =>
        checks.save({
          monitorId: id,
          checkedAt: new Date(Date.now() - secondsAgo * 1000),
          statusCode: errorType ? null : 200,
          latencyMs,
          success: !errorType,
          errorType,
          errorMessage: errorType ? 'SECRET internal detail 10.0.0.7' : null,
        });
      await save(130, null, 120);
      await save(70, 'TIMEOUT', 5000);
      await save(40, 'INTERNAL_ERROR', null);
      await save(10, null, 180);

      const response = await server.get(`/api/monitors/${id}/metrics?period=24h`, auth);
      assert.equal(response.status, 200, response.text);
      const { checks: counts, availability, latencyMs, freshness, coverage, window } = response.body.metrics;
      assert.deepEqual(counts, { total: 4, successful: 2, failed: 1, excluded: 1 });
      assert.deepEqual(availability, { eligibleChecks: 3, uptimePercentage: 66.6667, downtimePercentage: 33.3333 });
      assert.deepEqual([latencyMs.average, latencyMs.p50, latencyMs.max], [150, 150, 180]);
      assert.equal(freshness.status, 'FRESH');
      assert.ok(freshness.secondsSinceLastCheck >= 10 && freshness.secondsSinceLastCheck < 40);
      assert.equal(coverage.partial, false);
      assert.equal(coverage.assessedFrom, window.from);
      assert.deepEqual([coverage.expectedChecks, coverage.observedChecks, coverage.gapCount], [1440, 4, 1]);
      assert.doesNotMatch(response.text, /SECRET|10\.0\.0\.7|errorMessage/);

      const theirs = await server.get(`/api/monitors/${id}/metrics`, { authorization: `Bearer ${bob.token}` });
      const missing = await server.get('/api/monitors/doesnotexist/metrics', auth);
      assert.deepEqual([theirs.status, theirs.body], [404, missing.body]);
    } finally {
      await server.close();
    }
  });

  it('stays fast on a long history, using the (monitorId, checkedAt) index', async (t) => {
    // 30 days of one check a minute for four monitors, and 30 older days for the first.
    const ids = [await monitor(), await monitor(), await monitor(), await monitor()];
    const fill = (monitorId: string, endingAt: Date, count: number) => db.$executeRaw`
      INSERT INTO "Check" ("id", "monitorId", "checkedAt", "latencyMs", "success", "errorType")
      SELECT ${`it_${run}_`} || ${monitorId} || '_' || ${endingAt.getTime()}::text || '_' || g, ${monitorId},
             ${endingAt}::timestamptz - g * interval '60 seconds', (g % 500) + 1, g % 100 <> 0,
             CASE WHEN g % 100 = 0 THEN 'TIMEOUT' END
      FROM generate_series(1, ${count}::int) AS g`;
    for (const id of ids) await fill(id, TO, 43_200);
    await fill(ids[0]!, new Date(TO.getTime() - 30 * DAY), 43_200);
    await db.$executeRaw`ANALYZE "Check"`;

    const statements: Prisma.Sql[] = [];
    const recording = createPrismaMetricsStore({
      $queryRaw: ((strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(Prisma.sql(strings, ...values));
        return db.$queryRaw(strings, ...values);
      }) as PrismaClient['$queryRaw'],
      $transaction: db.$transaction.bind(db),
    });

    for (const [period, days] of [['24h', 1], ['30d', 30]] as const) {
      statements.length = 0;
      const from = new Date(TO.getTime() - days * DAY);
      const startedAt = performance.now();
      const result = await recording.read(owner, {
        monitorId: ids[0]!,
        from,
        to: TO,
        assessment: { from, gapThresholdSeconds: 90 },
      });
      const elapsed = performance.now() - startedAt;
      assert.equal(result.aggregates.total, days * 1440);
      assert.deepEqual([result.spacing!.observed, result.spacing!.gapCount], [days * 1440, 0]);
      assert.ok(elapsed < 2_000, `${period} took ${elapsed} ms`);
      t.diagnostic(`${period}: ${days * 1440} of 216000 rows in ${elapsed.toFixed(0)} ms`);

      for (const statement of statements) {
        const rows = await db.$queryRaw<Record<string, string>[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${statement}`);
        const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
        // Over 30 days this monitor is a fifth of the table, and reading all of it is then cheaper
        // than going through the index. Only for the small share is the index required.
        if (days === 1) {
          assert.match(plan, /Check_monitorId_checkedAt_idx/, plan);
          assert.doesNotMatch(plan, /Seq Scan on "Check"/, plan);
        }
        t.diagnostic(`${period} plan: ${/[A-Za-z ]*Scan[^\n(]*"?Check[^\n(]*/.exec(plan)?.[0].trim()}; ${/Execution Time: [^\n]*/.exec(plan)?.[0]}`);
      }
    }
  });
});
