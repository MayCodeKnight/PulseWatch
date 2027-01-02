/** GET /api/monitors/:id/metrics with in-memory stores: access, validation and the arithmetic. */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { CHECK_ERROR_TYPES } from '@pulsewatch/health-engine';
import { ERROR_TYPE_ELIGIBILITY, UNAVAILABLE_ERROR_TYPES } from '../src/modules/metrics/availability.js';
import type { MetricsData, MetricsQuery, MetricsStore } from '../src/modules/metrics/metrics.store.js';
import { startTestServer, type TestServer } from './helpers.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.parse('2030-01-01T00:00:00.000Z');

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const noLatency = { sampleCount: 0, average: null, min: null, max: null, p50: null, p95: null, p99: null };

type FakeData = Partial<MetricsData['aggregates']> & { latestCheckAt?: Date; observed?: number };

/** A store that records what it was asked and answers with `data`. */
function fakeStore() {
  const state: { queries: (MetricsQuery & { ownerId: string })[]; data: FakeData; store: MetricsStore } = {
    queries: [],
    data: {},
    store: {
      async read(ownerId, query) {
        state.queries.push({ ownerId, ...query });
        const { latestCheckAt = null, observed = 0, ...aggregates } = state.data;
        return {
          aggregates: { total: 0, successful: 0, failed: 0, latency: noLatency, ...aggregates },
          latestCheckAt,
          spacing: query.assessment && { observed, gapCount: 2, longestSeconds: 912.4 },
        };
      },
    },
  };
  return state;
}

describe('availability classification', () => {
  it('classifies every error type the health engine can produce, and no other', () => {
    assert.deepEqual(Object.keys(ERROR_TYPE_ELIGIBILITY).sort(), [...CHECK_ERROR_TYPES].sort());
    assert.deepEqual([...UNAVAILABLE_ERROR_TYPES].sort(), [
      'CONNECTION_REFUSED',
      'CONNECTION_RESET',
      'DNS_FAILURE',
      'HTTP_STATUS',
      'INVALID_RESPONSE',
      'NETWORK_UNREACHABLE',
      'TIMEOUT',
      'TLS_ERROR',
    ]);
  });
});

describe('GET /api/monitors/:id/metrics', () => {
  const metrics = fakeStore();
  let clock = START;
  let now = START;
  let server: TestServer;
  let alice: { token: string; userId: string };
  let bob: { token: string; userId: string };

  before(async () => {
    server = await startTestServer({
      metrics: metrics.store,
      monitorClock: () => new Date(clock),
      now: () => new Date(now),
    });
    alice = await server.loginAs('alice@example.com');
    bob = await server.loginAs('bob@example.com');
  });
  after(() => server.close());

  /** A monitor created at START; `at` moves the clock of the API and of the metrics. */
  async function monitor(body: Record<string, unknown> = {}) {
    clock = START;
    const response = await server.postJson(
      '/api/monitors',
      { name: 'm', url: 'https://api.example.com/', ...body },
      bearer(alice.token),
    );
    return response.body.monitor.id as string;
  }
  const at = (offsetMs: number) => {
    now = START + offsetMs;
  };
  const read = (id: string, query = '', token = alice.token) =>
    server.get(`/api/monitors/${id}/metrics${query}`, bearer(token));

  async function metricsOf(id: string, data: typeof metrics.data = {}, query = '') {
    metrics.data = data;
    const response = await read(id, query);
    assert.equal(response.status, 200, response.text);
    return response.body.metrics;
  }

  it('requires authentication and does not touch the history without it', async () => {
    const id = await monitor();
    const before = metrics.queries.length;
    for (const headers of [{}, bearer('not-a-token')]) {
      assert.equal((await server.get(`/api/monitors/${id}/metrics`, headers)).status, 401);
    }
    assert.equal(metrics.queries.length, before);
  });

  it('answers the same 404 for a monitor that is not yours, does not exist, or has a malformed id', async () => {
    const id = await monitor();
    const before = metrics.queries.length;
    for (const response of [
      await read(id, '', bob.token),
      await read('doesnotexist'),
      await read('a%00b'),
      await read('x'.repeat(200)),
    ]) {
      assert.equal(response.status, 404);
      assert.deepEqual(response.body, { error: { code: 'MONITOR_NOT_FOUND', message: 'Monitor not found' } });
    }
    assert.equal(metrics.queries.length, before, 'nothing was read');
  });

  it('reads only for the authenticated owner', async () => {
    const id = await monitor();
    await metricsOf(id);
    const query = metrics.queries.at(-1)!;
    assert.deepEqual([query.ownerId, query.monitorId], [alice.userId, id]);
  });

  it('supports 24h, 7d and 30d windows ending now, and defaults to 24h', async () => {
    const id = await monitor();
    at(40 * DAY);
    for (const [query, period, length] of [
      ['', '24h', DAY],
      ['?period=24h', '24h', DAY],
      ['?period=7d', '7d', 7 * DAY],
      ['?period=30d', '30d', 30 * DAY],
    ] as const) {
      const result = await metricsOf(id, {}, query);
      assert.equal(result.period, period);
      assert.deepEqual(result.window, {
        from: new Date(now - length).toISOString(),
        to: new Date(now).toISOString(),
      });
      const sent = metrics.queries.at(-1)!;
      assert.deepEqual([sent.from.getTime(), sent.to.getTime()], [now - length, now]);
    }
  });

  it('rejects any other period', async () => {
    const id = await monitor();
    for (const query of ['?period=1h', '?period=24H', '?period=', '?period=30d%20', '?period=24h&period=7d']) {
      const response = await read(id, query);
      assert.equal(response.status, 400, query);
      assert.equal(response.body.error.code, 'VALIDATION_ERROR');
      assert.equal(response.body.error.details[0].field, 'period');
    }
  });

  it('returns nulls, not zeros, when there is nothing to measure', async () => {
    const id = await monitor();
    at(2 * DAY);
    const response = await read(id);
    const result = response.body.metrics;
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(result.checks, { total: 0, successful: 0, failed: 0, excluded: 0 });
    assert.deepEqual(result.availability, { eligibleChecks: 0, uptimePercentage: null, downtimePercentage: null });
    assert.deepEqual(result.latencyMs, noLatency);
    assert.equal(result.freshness.latestCheckAt, null);
    assert.equal(result.freshness.secondsSinceLastCheck, null);
  });

  it('leaves excluded checks out of the percentages', async () => {
    const id = await monitor();
    const result = await metricsOf(id, { total: 10, successful: 3, failed: 1 });
    assert.deepEqual(result.checks, { total: 10, successful: 3, failed: 1, excluded: 6 });
    assert.deepEqual(result.availability, { eligibleChecks: 4, uptimePercentage: 75, downtimePercentage: 25 });

    const onlyExcluded = await metricsOf(id, { total: 5 });
    assert.equal(onlyExcluded.availability.uptimePercentage, null);
    assert.equal(onlyExcluded.availability.downtimePercentage, null);
  });

  it('does not round a single failure in a long history up to 100 %', async () => {
    const id = await monitor();
    const result = await metricsOf(id, { total: 43_200, successful: 43_199, failed: 1 }, '?period=30d');
    assert.equal(result.availability.uptimePercentage, 99.9977);
    assert.equal(result.availability.downtimePercentage, 0.0023);
  });

  it('reports latency in milliseconds with at most two decimals', async () => {
    const id = await monitor();
    const result = await metricsOf(id, {
      latency: { sampleCount: 3, average: 100 / 3, min: 10, max: 60, p50: 30, p95: 57.000000001, p99: 59.4 },
    });
    assert.deepEqual(result.latencyMs, {
      sampleCount: 3,
      average: 33.33,
      min: 10,
      max: 60,
      p50: 30,
      p95: 57,
      p99: 59.4,
    });
  });

  describe('coverage', () => {
    it('covers the whole window when the monitor was not changed inside it', async () => {
      const id = await monitor({ intervalSeconds: 300 });
      at(3 * DAY);
      const result = await metricsOf(id, { observed: 216 });
      assert.deepEqual(result.coverage, {
        unavailableReason: null,
        assessedFrom: result.window.from,
        partial: false,
        intervalSeconds: 300,
        expectedChecks: 288,
        observedChecks: 216,
        coveragePercentage: 75,
        gapThresholdSeconds: 450,
        gapCount: 2,
        longestGapSeconds: 912,
      });
    });

    it('covers only the time since an interval change, using the new interval', async () => {
      const id = await monitor({ intervalSeconds: 60 });
      clock = START + 2 * DAY;
      await server.patchJson(`/api/monitors/${id}`, { intervalSeconds: 600 }, bearer(alice.token));
      at(2 * DAY + 2 * HOUR);

      const result = await metricsOf(id, { observed: 12 });
      assert.equal(result.coverage.assessedFrom, new Date(clock).toISOString());
      assert.equal(result.coverage.partial, true);
      assert.equal(result.coverage.expectedChecks, 12);
      assert.equal(result.coverage.coveragePercentage, 100);
      assert.deepEqual(metrics.queries.at(-1)!.assessment, { from: new Date(clock), gapThresholdSeconds: 900 });
      // Availability still covers the whole window.
      assert.equal(metrics.queries.at(-1)!.from.getTime(), now - DAY);
    });

    it('does not exceed 100 % when there are more checks than expected', async () => {
      const id = await monitor({ intervalSeconds: 3600 });
      at(3 * DAY);
      assert.equal((await metricsOf(id, { observed: 30 })).coverage.coveragePercentage, 100);
    });

    it('is not assessed within one interval of a change, or while the monitor is paused', async () => {
      const id = await monitor({ intervalSeconds: 600 });
      at(599_000);
      let result = await metricsOf(id);
      assert.equal(result.coverage.unavailableReason, 'RECENTLY_CHANGED');
      assert.equal(metrics.queries.at(-1)!.assessment, null);
      for (const key of ['assessedFrom', 'partial', 'expectedChecks', 'observedChecks', 'coveragePercentage', 'gapCount', 'longestGapSeconds']) {
        assert.equal(result.coverage[key], null, key);
      }

      await server.patchJson(`/api/monitors/${id}`, { isActive: false }, bearer(alice.token));
      at(5 * DAY);
      result = await metricsOf(id);
      assert.equal(result.coverage.unavailableReason, 'MONITOR_PAUSED');
      assert.equal(result.freshness.status, 'PAUSED');
      assert.equal(metrics.queries.at(-1)!.assessment, null);
    });
  });

  describe('freshness', () => {
    it('is fresh up to 1.5 intervals after the last check, then stale', async () => {
      const id = await monitor({ intervalSeconds: 60 });
      at(DAY);
      const latest = (secondsAgo: number) => ({ latestCheckAt: new Date(now - secondsAgo * 1000) });

      let { freshness } = await metricsOf(id, latest(90));
      assert.deepEqual(freshness, {
        status: 'FRESH',
        latestCheckAt: new Date(now - 90_000).toISOString(),
        secondsSinceLastCheck: 90,
        staleAfterSeconds: 90,
      });
      ({ freshness } = await metricsOf(id, latest(91)));
      assert.equal(freshness.status, 'STALE');
      ({ freshness } = await metricsOf(id, latest(-5)));
      assert.equal(freshness.secondsSinceLastCheck, 0, 'a worker clock slightly ahead is not negative');
    });

    it('waits for the first check after a change before calling a monitor stale', async () => {
      const id = await monitor({ intervalSeconds: 60 });
      at(30_000);
      assert.equal((await metricsOf(id)).freshness.status, 'PENDING');
      at(91_000);
      assert.equal((await metricsOf(id)).freshness.status, 'STALE');
    });
  });
});
