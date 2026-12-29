import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  OwnerNotFoundError,
  type Monitor,
  type MonitorStore,
} from '../src/modules/monitors/monitor.store.js';
import {
  createInMemoryMonitorStore,
  startTestServer,
  type ApiResponse,
  type TestServer,
  type TestServerOptions,
} from './helpers.js';

const MONITORS = '/api/monitors';
const MONITOR_FIELDS = ['createdAt', 'expectedStatus', 'id', 'intervalSeconds', 'isActive', 'name', 'timeoutMs', 'updatedAt', 'url'];

const VALID = {
  name: 'Payments API',
  url: 'https://api.example.com/health',
  intervalSeconds: 120,
  timeoutMs: 5000,
  expectedStatus: 204,
} as const;

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

/** Each call returns a time 1 second after the previous one, so "newest first" is unambiguous. */
function steppingClock(startIso = '2026-01-01T00:00:00.000Z', stepMs = 1000) {
  let t = Date.parse(startIso) - stepMs;
  return () => new Date((t += stepMs));
}

interface Session {
  server: TestServer;
  alice: { token: string; userId: string };
  bob: { token: string; userId: string };
}

/** Starts a server with two registered users, runs `fn`, and always shuts the server down. */
async function withSession<T>(options: TestServerOptions, fn: (s: Session) => Promise<T>): Promise<T> {
  const server = await startTestServer(options);
  try {
    const alice = await server.loginAs('alice@example.com');
    const bob = await server.loginAs('bob@example.com');
    return await fn({ server, alice, bob });
  } finally {
    await server.close();
  }
}

const create = (server: TestServer, token: string, body: Record<string, unknown> = VALID) =>
  server.postJson(MONITORS, body, bearer(token));
const list = (server: TestServer, token: string, query = '') => server.get(`${MONITORS}${query}`, bearer(token));
const detail = (server: TestServer, token: string, id: string) => server.get(`${MONITORS}/${id}`, bearer(token));

async function createdId(server: TestServer, token: string, body?: Record<string, unknown>): Promise<string> {
  const res = await create(server, token, body);
  assert.equal(res.status, 201, `test setup: creation failed: ${res.text}`);
  return res.body.monitor.id as string;
}

const NOT_FOUND = { error: { code: 'MONITOR_NOT_FOUND', message: 'Monitor not found' } };

function assertNotFound(res: ApiResponse) {
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, NOT_FOUND);
}

function fieldsOf(res: ApiResponse): string[] {
  return (res.body.error.details as Array<{ field: string }>).map((d) => d.field);
}

// ---------------------------------------------------------------------------------------------

describe('monitors: authentication is required on every endpoint', () => {
  let server: TestServer;
  let id: string;
  before(async () => {
    server = await startTestServer();
    const alice = await server.loginAs();
    id = await createdId(server, alice.token);
  });
  after(() => server.close());

  const calls: Array<[string, (s: TestServer, headers?: Record<string, string>) => Promise<ApiResponse>]> = [
    ['POST /api/monitors', (s, h) => s.postJson(MONITORS, VALID, h)],
    ['GET /api/monitors', (s, h) => s.get(MONITORS, h)],
    ['GET /api/monitors/:id', (s, h) => s.get(`${MONITORS}/${id}`, h)],
    ['PATCH /api/monitors/:id', (s, h) => s.patchJson(`${MONITORS}/${id}`, { name: 'hacked' }, h)],
    ['DELETE /api/monitors/:id', (s, h) => s.delete(`${MONITORS}/${id}`, h)],
  ];

  for (const [label, call] of calls) {
    it(`${label} without a token -> 401 AUTH_REQUIRED`, async () => {
      const res = await call(server);
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, 'AUTH_REQUIRED');
      assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/);
    });

    it(`${label} with an invalid token -> 401 TOKEN_INVALID`, async () => {
      const res = await call(server, bearer('not.a.real-token'));
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, 'TOKEN_INVALID');
    });
  }

  it('authentication is checked before validation and before anything is touched', async () => {
    assert.equal((await server.postJson(MONITORS, { name: '' })).status, 401, 'invalid body, no token -> 401, not 400');
    assert.equal((await server.delete(`${MONITORS}/${id}`)).status, 401);
    assert.equal(server.monitorRows.size, 1, 'the unauthenticated DELETE did not delete anything');
    assert.equal(server.monitorRows.get(id)?.name, VALID.name, 'the unauthenticated PATCH did not change anything');
  });

  it('answers unknown sub-paths with 401 too (the guard covers the whole router)', async () => {
    assert.equal((await server.get(`${MONITORS}/a/b/c`)).status, 401);
  });
});

describe('POST /api/monitors', () => {
  it('creates a monitor owned by the caller and returns exactly the public fields', async () => {
    await withSession({}, async ({ server, alice }) => {
      const res = await create(server, alice.token);

      assert.equal(res.status, 201);
      assert.deepEqual(Object.keys(res.body).sort(), ['monitor']);
      const monitor = res.body.monitor as Monitor;
      assert.deepEqual(Object.keys(monitor).sort(), MONITOR_FIELDS, 'no userId and no extra columns');
      assert.deepEqual(
        { name: monitor.name, url: monitor.url, intervalSeconds: monitor.intervalSeconds, timeoutMs: monitor.timeoutMs, expectedStatus: monitor.expectedStatus, isActive: monitor.isActive },
        { ...VALID, isActive: true },
      );
      assert.ok(!res.text.includes(alice.userId), 'the owner id is not part of the response');
      assert.equal(server.monitorRows.get(monitor.id)?.userId, alice.userId, 'stored with the token owner');
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  });

  it('uses the database defaults when the optional fields are omitted (300 s, 10 000 ms, 200, active)', async () => {
    await withSession({}, async ({ server, alice }) => {
      const res = await create(server, alice.token, { name: 'Minimal', url: 'https://example.com' });

      assert.equal(res.status, 201);
      assert.equal(res.body.monitor.intervalSeconds, 300);
      assert.equal(res.body.monitor.timeoutMs, 10_000);
      assert.equal(res.body.monitor.expectedStatus, 200);
      assert.equal(res.body.monitor.isActive, true);
    });
  });

  it('stores name and url exactly as submitted - nothing is trimmed, lower-cased or normalised', async () => {
    await withSession({}, async ({ server, alice }) => {
      const body = { name: 'Mixed  Case  Name', url: 'HTTPS://Example.COM:443/Path/?Q=1&b=%20#Frag' };
      const res = await create(server, alice.token, body);

      assert.equal(res.status, 201);
      assert.equal(res.body.monitor.name, body.name);
      assert.equal(res.body.monitor.url, body.url);
    });
  });

  it('accepts the boundary values of every numeric field', async () => {
    await withSession({}, async ({ server, alice }) => {
      for (const body of [
        { intervalSeconds: 60, timeoutMs: 1000, expectedStatus: 200 },
        { intervalSeconds: 86_400, timeoutMs: 30_000, expectedStatus: 599 },
      ]) {
        const res = await create(server, alice.token, { name: 'Edge', url: 'https://example.com', ...body });
        assert.equal(res.status, 201, JSON.stringify(body));
        assert.equal(res.body.monitor.intervalSeconds, body.intervalSeconds);
      }
      assert.equal((await create(server, alice.token, { name: 'x'.repeat(100), url: 'https://example.com' })).status, 201);
    });
  });

  it('ignores client-supplied owner, id, state and timestamps (no mass assignment)', async () => {
    await withSession({ monitorClock: steppingClock('2026-06-01T00:00:00.000Z') }, async ({ server, alice, bob }) => {
      const res = await create(server, alice.token, {
        ...VALID,
        userId: bob.userId,
        user: { connect: { id: bob.userId } },
        ownerId: bob.userId,
        id: 'attacker-chosen-id',
        isActive: false,
        createdAt: '2000-01-01T00:00:00.000Z',
        updatedAt: '2000-01-01T00:00:00.000Z',
      });

      assert.equal(res.status, 201);
      const stored = server.monitorRows.get(res.body.monitor.id)!;
      assert.equal(stored.userId, alice.userId, 'the owner is the authenticated user, whatever the body says');
      assert.notEqual(res.body.monitor.id, 'attacker-chosen-id');
      assert.equal(res.body.monitor.isActive, true);
      assert.ok(res.body.monitor.createdAt.startsWith('2026-06-01'), 'timestamps come from the server');

      assert.equal((await list(server, bob.token)).body.data.length, 0, 'it did not appear in the other user\'s list');
      assert.equal((await list(server, alice.token)).body.data.length, 1);
    });
  });

  const invalid: Array<[string, Record<string, unknown>, string]> = [
    ['name missing', { url: VALID.url }, 'name'],
    ['name empty', { name: '', url: VALID.url }, 'name'],
    ['name only spaces', { name: '   ', url: VALID.url }, 'name'],
    ['name with leading space (never silently trimmed)', { name: ' Payments', url: VALID.url }, 'name'],
    ['name with trailing space', { name: 'Payments ', url: VALID.url }, 'name'],
    ['name too long (101)', { name: 'x'.repeat(101), url: VALID.url }, 'name'],
    ['name not a string', { name: 42, url: VALID.url }, 'name'],
    ['url missing', { name: 'A' }, 'url'],
    ['url empty', { name: 'A', url: '' }, 'url'],
    ['url malformed', { name: 'A', url: 'not a url' }, 'url'],
    ['url without scheme', { name: 'A', url: 'example.com/health' }, 'url'],
    ['url with unsupported protocol (ftp)', { name: 'A', url: 'ftp://example.com/file' }, 'url'],
    ['url with unsupported protocol (file)', { name: 'A', url: 'file:///etc/passwd' }, 'url'],
    ['url with unsupported protocol (javascript)', { name: 'A', url: 'javascript:alert(1)' }, 'url'],
    ['url with embedded credentials', { name: 'A', url: 'https://user:pass@example.com' }, 'url'],
    ['url with username only', { name: 'A', url: 'https://user@example.com' }, 'url'],
    ['url pointing at localhost', { name: 'A', url: 'http://localhost:8080/' }, 'url'],
    ['url pointing at loopback IP', { name: 'A', url: 'http://127.0.0.1/' }, 'url'],
    ['url pointing at a private IP', { name: 'A', url: 'http://192.168.1.10/' }, 'url'],
    ['url pointing at the cloud metadata IP', { name: 'A', url: 'http://169.254.169.254/latest/meta-data/' }, 'url'],
    ['url with surrounding whitespace (never silently trimmed)', { name: 'A', url: ' https://example.com ' }, 'url'],
    ['url too long', { name: 'A', url: `https://example.com/${'a'.repeat(2048)}` }, 'url'],
    ['url not a string', { name: 'A', url: 12345 }, 'url'],
    ['interval below minimum (59)', { ...VALID, intervalSeconds: 59 }, 'intervalSeconds'],
    ['interval above maximum (86401)', { ...VALID, intervalSeconds: 86_401 }, 'intervalSeconds'],
    ['interval negative', { ...VALID, intervalSeconds: -60 }, 'intervalSeconds'],
    ['interval fractional', { ...VALID, intervalSeconds: 60.5 }, 'intervalSeconds'],
    ['interval sent as a string (never coerced)', { ...VALID, intervalSeconds: '300' }, 'intervalSeconds'],
    ['interval null', { ...VALID, intervalSeconds: null }, 'intervalSeconds'],
    ['timeout below minimum (999)', { ...VALID, timeoutMs: 999 }, 'timeoutMs'],
    ['timeout above maximum (30001)', { ...VALID, timeoutMs: 30_001 }, 'timeoutMs'],
    ['timeout fractional', { ...VALID, timeoutMs: 1000.5 }, 'timeoutMs'],
    ['timeout sent as a string', { ...VALID, timeoutMs: '5000' }, 'timeoutMs'],
    ['expectedStatus below 200', { ...VALID, expectedStatus: 199 }, 'expectedStatus'],
    ['expectedStatus above 599', { ...VALID, expectedStatus: 600 }, 'expectedStatus'],
    ['expectedStatus fractional', { ...VALID, expectedStatus: 200.5 }, 'expectedStatus'],
    ['expectedStatus sent as a string', { ...VALID, expectedStatus: '200' }, 'expectedStatus'],
  ];
  for (const [label, body, field] of invalid) {
    it(`rejects with 400 VALIDATION_ERROR: ${label}`, async () => {
      await withSession({}, async ({ server, alice }) => {
        const res = await create(server, alice.token, body);

        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, 'VALIDATION_ERROR');
        assert.ok(fieldsOf(res).includes(field), `expected an issue on "${field}", got ${fieldsOf(res).join(',')}`);
        assert.equal(server.monitorRows.size, 0, 'nothing was stored');
      });
    });
  }

  it('reports every invalid field at once, and never echoes the submitted URL or credentials', async () => {
    await withSession({}, async ({ server, alice }) => {
      const res = await create(server, alice.token, {
        name: '',
        url: 'https://admin:hunter2-secret@internal.example.com',
        intervalSeconds: 5,
        timeoutMs: 1,
        expectedStatus: 700,
      });

      assert.equal(res.status, 400);
      assert.deepEqual([...new Set(fieldsOf(res))].sort(), ['expectedStatus', 'intervalSeconds', 'name', 'timeoutMs', 'url']);
      assert.ok(!res.text.includes('hunter2-secret') && !res.text.includes('admin:'), 'credentials were echoed back');
    });
  });

  it('rejects an empty body and malformed JSON with 400', async () => {
    await withSession({}, async ({ server, alice }) => {
      assert.equal((await server.postJson(MONITORS, {}, bearer(alice.token))).status, 400);
      const broken = await server.postRaw(MONITORS, '{"name":', 'application/json', bearer(alice.token));
      assert.equal(broken.status, 400);
      assert.equal(broken.body.error.code, 'INVALID_JSON');
      const wrongType = await server.postRaw(MONITORS, 'name=x', 'text/plain', bearer(alice.token));
      assert.equal(wrongType.status, 400);
      assert.equal(server.monitorRows.size, 0);
    });
  });
});

describe('GET /api/monitors (list and pagination)', () => {
  it('returns an empty page for a user without monitors', async () => {
    await withSession({}, async ({ server, alice }) => {
      const res = await list(server, alice.token);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { data: [], pagination: { limit: 20, hasMore: false, nextCursor: null } });
    });
  });

  it('returns only the caller\'s monitors, newest first, with the public fields only', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice, bob }) => {
      const a1 = await createdId(server, alice.token, { name: 'A1', url: 'https://a1.example.com' });
      await createdId(server, bob.token, { name: 'B1', url: 'https://b1.example.com' });
      const a2 = await createdId(server, alice.token, { name: 'A2', url: 'https://a2.example.com' });

      const res = await list(server, alice.token);
      assert.equal(res.status, 200);
      assert.deepEqual(res.body.data.map((m: Monitor) => m.id), [a2, a1], 'newest first, bob\'s monitor absent');
      for (const monitor of res.body.data) assert.deepEqual(Object.keys(monitor).sort(), MONITOR_FIELDS);
      assert.ok(!res.text.includes('B1') && !res.text.includes(bob.userId));
      assert.equal(res.headers.get('cache-control'), 'no-store');
    });
  });

  it('gives the same answer every time (deterministic order)', async () => {
    await withSession({ monitorClock: () => new Date('2026-01-01T00:00:00.000Z') }, async ({ server, alice }) => {
      for (let i = 0; i < 6; i++) await createdId(server, alice.token, { name: `M${i}`, url: 'https://example.com' });
      const first = (await list(server, alice.token)).text;
      for (let i = 0; i < 3; i++) assert.equal((await list(server, alice.token)).text, first);
    });
  });

  it('pages through all monitors with a cursor: no gaps, no duplicates, correct metadata', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice }) => {
      const created: string[] = [];
      for (let i = 1; i <= 7; i++) created.push(await createdId(server, alice.token, { name: `M${i}`, url: 'https://example.com' }));
      const expected = [...created].reverse(); // newest first

      const seen: string[] = [];
      const pageSizes: number[] = [];
      const hasMoreFlags: boolean[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const res: ApiResponse = await list(server, alice.token, `?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
        assert.equal(res.status, 200);
        assert.equal(res.body.pagination.limit, 3);
        seen.push(...res.body.data.map((m: Monitor) => m.id));
        pageSizes.push(res.body.data.length);
        hasMoreFlags.push(res.body.pagination.hasMore);
        cursor = res.body.pagination.nextCursor;
        assert.equal(cursor === null, !res.body.pagination.hasMore, 'nextCursor is present exactly when hasMore is true');
        if (!cursor) break;
      }

      assert.deepEqual(seen, expected, 'every monitor exactly once, in order');
      assert.deepEqual(pageSizes, [3, 3, 1]);
      assert.deepEqual(hasMoreFlags, [true, true, false]);
    });
  });

  it('says hasMore=false (no phantom empty page) when the monitors fill the last page exactly', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice }) => {
      for (let i = 0; i < 4; i++) await createdId(server, alice.token);
      const first = await list(server, alice.token, '?limit=2');
      const second = await list(server, alice.token, `?limit=2&cursor=${first.body.pagination.nextCursor}`);

      assert.equal(first.body.pagination.hasMore, true);
      assert.equal(second.body.data.length, 2);
      assert.deepEqual(second.body.pagination, { limit: 2, hasMore: false, nextCursor: null });
    });
  });

  it('keeps paging correctly when many monitors share the same createdAt (ties are broken by id)', async () => {
    await withSession({ monitorClock: () => new Date('2026-01-01T00:00:00.000Z') }, async ({ server, alice }) => {
      const created: string[] = [];
      for (let i = 0; i < 5; i++) created.push(await createdId(server, alice.token));

      const seen: string[] = [];
      let cursor: string | null = null;
      for (let guard = 0; guard < 10; guard++) {
        const res: ApiResponse = await list(server, alice.token, `?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
        seen.push(...res.body.data.map((m: Monitor) => m.id));
        cursor = res.body.pagination.nextCursor;
        if (!cursor) break;
      }

      assert.equal(new Set(seen).size, 5, 'no duplicates');
      assert.deepEqual(seen, [...created].sort().reverse(), 'all five, in id-descending order');
    });
  });

  it('is stable while the data changes: deleting the cursor row or adding a monitor does not skip or repeat rows', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice }) => {
      const ids: string[] = [];
      for (let i = 1; i <= 6; i++) ids.push(await createdId(server, alice.token));
      const [m1, m2, m3, m4] = ids as [string, string, string, string];
      // list order is m6, m5, m4, m3, m2, m1

      const page1 = await list(server, alice.token, '?limit=3'); // m6, m5, m4
      assert.deepEqual(page1.body.data.map((m: Monitor) => m.id), [ids[5], ids[4], m4]);
      const cursor = page1.body.pagination.nextCursor as string;

      assert.equal((await server.delete(`${MONITORS}/${m4}`, bearer(alice.token))).status, 204); // the cursor row itself
      await createdId(server, alice.token); // a brand-new, newest monitor

      const page2 = await list(server, alice.token, `?limit=3&cursor=${cursor}`);
      assert.deepEqual(page2.body.data.map((m: Monitor) => m.id), [m3, m2, m1], 'continues right after the deleted row');
      assert.equal(page2.body.pagination.hasMore, false);
    });
  });

  it('uses a default page size of 20 and accepts limit 1 and 100', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice }) => {
      for (let i = 0; i < 25; i++) await createdId(server, alice.token);

      const byDefault = await list(server, alice.token);
      assert.equal(byDefault.body.data.length, 20);
      assert.equal(byDefault.body.pagination.limit, 20);
      assert.equal(byDefault.body.pagination.hasMore, true);

      assert.equal((await list(server, alice.token, '?limit=1')).body.data.length, 1);
      const max = await list(server, alice.token, '?limit=100');
      assert.equal(max.body.data.length, 25);
      assert.equal(max.body.pagination.hasMore, false);
    });
  });

  const badLimits = ['0', '101', '-1', '1.5', 'abc', '', '1e1', ' 5', '5 ', '0x10', '1000'];
  for (const limit of badLimits) {
    it(`rejects limit=${JSON.stringify(limit)} with 400`, async () => {
      await withSession({}, async ({ server, alice }) => {
        const res = await list(server, alice.token, `?limit=${encodeURIComponent(limit)}`);
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, 'VALIDATION_ERROR');
        assert.ok(fieldsOf(res).includes('limit'));
      });
    });
  }

  it('rejects a repeated limit parameter instead of guessing which one was meant', async () => {
    await withSession({}, async ({ server, alice }) => {
      assert.equal((await list(server, alice.token, '?limit=1&limit=2')).status, 400);
    });
  });

  const badCursors: Array<[string, string]> = [
    ['not base64url / not JSON', 'garbage!!'],
    ['base64url of non-JSON', Buffer.from('hello').toString('base64url')],
    ['JSON of the wrong shape', Buffer.from('{"a":1}').toString('base64url')],
    ['JSON array', Buffer.from('[1,2]').toString('base64url')],
    ['a date that is not canonical ISO', Buffer.from(JSON.stringify({ t: '2026-01-01', i: 'abc' })).toString('base64url')],
    ['an impossible date', Buffer.from(JSON.stringify({ t: '2026-13-45T00:00:00.000Z', i: 'abc' })).toString('base64url')],
    ['an id with illegal characters', Buffer.from(JSON.stringify({ t: '2026-01-01T00:00:00.000Z', i: "x'; DROP TABLE" })).toString('base64url')],
    ['an id that is not a string', Buffer.from(JSON.stringify({ t: '2026-01-01T00:00:00.000Z', i: 5 })).toString('base64url')],
  ];
  for (const [label, cursor] of badCursors) {
    it(`rejects a cursor that is ${label} with 400 INVALID_CURSOR`, async () => {
      await withSession({}, async ({ server, alice }) => {
        const res = await list(server, alice.token, `?cursor=${encodeURIComponent(cursor)}`);
        assert.equal(res.status, 400);
        assert.equal(res.body.error.code, 'INVALID_CURSOR');
      });
    });
  }

  it('rejects an empty cursor with 400', async () => {
    await withSession({}, async ({ server, alice }) => {
      assert.equal((await list(server, alice.token, '?cursor=')).status, 400);
    });
  });

  it('a cursor taken from another user\'s list cannot reveal anything: it only sets a position in the caller\'s own list', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice, bob }) => {
      for (let i = 0; i < 3; i++) await createdId(server, alice.token, { name: `Alice secret ${i}`, url: 'https://alice.example.com' });
      const b1 = await createdId(server, bob.token, { name: 'Bob only', url: 'https://bob.example.com' });
      const aliceCursor = (await list(server, alice.token, '?limit=1')).body.pagination.nextCursor as string;

      const res = await list(server, bob.token, `?cursor=${aliceCursor}`);
      assert.equal(res.status, 200);
      assert.ok(res.body.data.every((m: Monitor) => m.id === b1), 'only bob\'s own monitors can appear');
      assert.ok(!res.text.includes('Alice secret'));
    });
  });
});

describe('GET /api/monitors/:id', () => {
  it('returns the caller\'s own monitor', async () => {
    await withSession({}, async ({ server, alice }) => {
      const created = (await create(server, alice.token)).body.monitor as Monitor;
      const res = await detail(server, alice.token, created.id);

      assert.equal(res.status, 200);
      assert.deepEqual(res.body, { monitor: created });
      assert.deepEqual(Object.keys(res.body.monitor).sort(), MONITOR_FIELDS);
    });
  });

  it('answers 404 MONITOR_NOT_FOUND for an id that does not exist', async () => {
    await withSession({}, async ({ server, alice }) => {
      assertNotFound(await detail(server, alice.token, 'cldoesnotexist0000000000000'));
    });
  });

  it('answers 404 (never 500) for ids that cannot be real ids', async () => {
    await withSession({}, async ({ server, alice }) => {
      for (const id of ['%00', 'a'.repeat(65), 'x%20y', "'%20OR%201=1", '..%2F..%2Fetc', '%E0%A4%A', '%00abc']) {
        const res = await detail(server, alice.token, id);
        assert.ok(res.status === 404 || res.status === 400, `unexpected ${res.status} for ${id}`);
        assert.notEqual(res.status, 500);
      }
      assertNotFound(await detail(server, alice.token, '%00'));
      assertNotFound(await detail(server, alice.token, 'a'.repeat(65)));
    });
  });
});

describe('PATCH /api/monitors/:id', () => {
  it('updates each field individually and leaves the others (and id / createdAt) alone', async () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    await withSession({ monitorClock: () => now }, async ({ server, alice }) => {
      const original = (await create(server, alice.token)).body.monitor as Monitor;

      const changes: Array<Partial<Monitor>> = [
        { name: 'Renamed' },
        { url: 'https://other.example.org/status' },
        { intervalSeconds: 600 },
        { timeoutMs: 2500 },
        { expectedStatus: 301 },
      ];
      let expected: Monitor = { ...original };
      for (const change of changes) {
        now = new Date(now.getTime() + 60_000);
        const res = await server.patchJson(`${MONITORS}/${original.id}`, change, bearer(alice.token));

        expected = { ...expected, ...change, updatedAt: now.toISOString() as unknown as Date };
        assert.equal(res.status, 200, JSON.stringify(change));
        assert.deepEqual(res.body, { monitor: expected }, `after ${JSON.stringify(change)}`);
      }
      assert.equal(expected.id, original.id);
      assert.equal(expected.createdAt, original.createdAt, 'createdAt never changes');
    });
  });

  it('updates several fields at once', async () => {
    await withSession({}, async ({ server, alice }) => {
      const id = await createdId(server, alice.token);
      const res = await server.patchJson(`${MONITORS}/${id}`, { name: 'Both', timeoutMs: 1500, intervalSeconds: 90 }, bearer(alice.token));

      assert.equal(res.status, 200);
      assert.deepEqual(
        { name: res.body.monitor.name, timeoutMs: res.body.monitor.timeoutMs, intervalSeconds: res.body.monitor.intervalSeconds, url: res.body.monitor.url },
        { name: 'Both', timeoutMs: 1500, intervalSeconds: 90, url: VALID.url },
      );
    });
  });

  it('deactivates and reactivates with isActive, changing nothing else', async () => {
    await withSession({}, async ({ server, alice }) => {
      const original = (await create(server, alice.token)).body.monitor as Monitor;
      assert.equal(original.isActive, true);

      const off = await server.patchJson(`${MONITORS}/${original.id}`, { isActive: false }, bearer(alice.token));
      assert.equal(off.status, 200);
      assert.equal(off.body.monitor.isActive, false);
      assert.equal((await detail(server, alice.token, original.id)).body.monitor.isActive, false, 'persisted');
      assert.deepEqual({ ...off.body.monitor, isActive: true, updatedAt: null }, { ...original, updatedAt: null });

      const on = await server.patchJson(`${MONITORS}/${original.id}`, { isActive: true }, bearer(alice.token));
      assert.equal(on.body.monitor.isActive, true);
    });
  });

  it('validates only the fields that were sent, and applies nothing if any of them is invalid', async () => {
    await withSession({}, async ({ server, alice }) => {
      const original = (await create(server, alice.token)).body.monitor as Monitor;

      const onlyBad = await server.patchJson(`${MONITORS}/${original.id}`, { intervalSeconds: 10 }, bearer(alice.token));
      assert.equal(onlyBad.status, 400);
      assert.deepEqual(fieldsOf(onlyBad), ['intervalSeconds'], 'fields that were not sent are not reported');

      const mixed = await server.patchJson(`${MONITORS}/${original.id}`, { name: 'Valid new name', url: 'ftp://nope.example.com' }, bearer(alice.token));
      assert.equal(mixed.status, 400);
      assert.deepEqual(fieldsOf(mixed), ['url']);

      assert.deepEqual((await detail(server, alice.token, original.id)).body.monitor, original, 'nothing was changed, not even the valid name');
    });
  });

  const badPatches: Array<[string, unknown, string]> = [
    ['isActive as a string', { isActive: 'false' }, 'isActive'],
    ['isActive as a number', { isActive: 0 }, 'isActive'],
    ['isActive null', { isActive: null }, 'isActive'],
    ['name with surrounding whitespace', { name: ' x ' }, 'name'],
    ['url to localhost', { url: 'http://localhost/' }, 'url'],
    ['url with credentials', { url: 'https://a:b@example.com' }, 'url'],
    ['timeout out of range', { timeoutMs: 31_000 }, 'timeoutMs'],
    ['expectedStatus out of range', { expectedStatus: 100 }, 'expectedStatus'],
  ];
  for (const [label, body, field] of badPatches) {
    it(`rejects with 400: ${label}`, async () => {
      await withSession({}, async ({ server, alice }) => {
        const id = await createdId(server, alice.token);
        const res = await server.patchJson(`${MONITORS}/${id}`, body, bearer(alice.token));
        assert.equal(res.status, 400);
        assert.deepEqual(fieldsOf(res), [field]);
      });
    });
  }

  it('rejects an empty update, including one that only contains fields a client may not change', async () => {
    await withSession({}, async ({ server, alice, bob }) => {
      const id = await createdId(server, alice.token);
      for (const body of [{}, { userId: bob.userId }, { id: 'other', createdAt: '2000-01-01T00:00:00.000Z', updatedAt: '2000-01-01T00:00:00.000Z' }]) {
        const res = await server.patchJson(`${MONITORS}/${id}`, body, bearer(alice.token));
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      }
      assert.equal(server.monitorRows.get(id)?.userId, alice.userId);
    });
  });

  it('cannot change id, owner or timestamps even when sent together with valid changes', async () => {
    await withSession({ monitorClock: steppingClock('2026-03-01T00:00:00.000Z') }, async ({ server, alice, bob }) => {
      const original = (await create(server, alice.token)).body.monitor as Monitor;

      const res = await server.patchJson(
        `${MONITORS}/${original.id}`,
        { name: 'Legit change', userId: bob.userId, ownerId: bob.userId, id: 'hijacked', createdAt: '1999-01-01T00:00:00.000Z', updatedAt: '1999-01-01T00:00:00.000Z' },
        bearer(alice.token),
      );

      assert.equal(res.status, 200);
      assert.equal(res.body.monitor.name, 'Legit change');
      assert.equal(res.body.monitor.id, original.id);
      assert.equal(res.body.monitor.createdAt, original.createdAt);
      assert.ok(!res.body.monitor.updatedAt.startsWith('1999'));
      assert.equal(server.monitorRows.get(original.id)?.userId, alice.userId, 'still alice\'s');
      assert.equal(server.monitorRows.has('hijacked'), false);
      assertNotFound(await detail(server, bob.token, original.id));
    });
  });

  it('answers 404 for a monitor that does not exist', async () => {
    await withSession({}, async ({ server, alice }) => {
      assertNotFound(await server.patchJson(`${MONITORS}/cldoesnotexist0000000000000`, { name: 'x' }, bearer(alice.token)));
    });
  });
});

describe('DELETE /api/monitors/:id', () => {
  it('deletes the caller\'s monitor: 204 with no body, then it is gone everywhere', async () => {
    await withSession({ monitorClock: steppingClock() }, async ({ server, alice }) => {
      const keep = await createdId(server, alice.token, { name: 'Keep', url: 'https://keep.example.com' });
      const doomed = await createdId(server, alice.token, { name: 'Doomed', url: 'https://doomed.example.com' });

      const res = await server.delete(`${MONITORS}/${doomed}`, bearer(alice.token));
      assert.equal(res.status, 204);
      assert.equal(res.text, '');

      assertNotFound(await detail(server, alice.token, doomed));
      assert.deepEqual((await list(server, alice.token)).body.data.map((m: Monitor) => m.id), [keep]);
      assert.equal(server.monitorRows.has(doomed), false);
    });
  });

  it('answers 404 when deleting something that does not exist or was already deleted', async () => {
    await withSession({}, async ({ server, alice }) => {
      const id = await createdId(server, alice.token);
      assert.equal((await server.delete(`${MONITORS}/${id}`, bearer(alice.token))).status, 204);
      assertNotFound(await server.delete(`${MONITORS}/${id}`, bearer(alice.token)));
      assertNotFound(await server.delete(`${MONITORS}/cldoesnotexist0000000000000`, bearer(alice.token)));
    });
  });
});

describe('authorization: users can never reach each other\'s monitors', () => {
  const SECRET_NAME = 'Alice-internal-billing-monitor';
  const SECRET_URL = 'https://billing.alice-corp.example.com/health';

  async function setup(s: Session) {
    const id = await createdId(s.server, s.alice.token, { name: SECRET_NAME, url: SECRET_URL });
    return { id, snapshot: structuredClone(s.server.monitorRows.get(id)!) };
  }

  it('control: the owner CAN read, update and delete her monitor (so the 404s below are about ownership)', async () => {
    await withSession({}, async (s) => {
      const { id } = await setup(s);
      assert.equal((await detail(s.server, s.alice.token, id)).status, 200);
      assert.equal((await s.server.patchJson(`${MONITORS}/${id}`, { name: 'Mine' }, bearer(s.alice.token))).status, 200);
      assert.equal((await s.server.delete(`${MONITORS}/${id}`, bearer(s.alice.token))).status, 204);
    });
  });

  it('User B cannot GET user A\'s monitor: 404, identical to a monitor that does not exist', async () => {
    await withSession({}, async (s) => {
      const { id } = await setup(s);

      const foreign = await detail(s.server, s.bob.token, id);
      const missing = await detail(s.server, s.bob.token, 'cldoesnotexist0000000000000');

      assertNotFound(foreign);
      assert.equal(foreign.text, missing.text, 'byte-identical body');
      assert.equal(foreign.headers.get('content-type'), missing.headers.get('content-type'));
      assert.equal(foreign.headers.get('www-authenticate'), missing.headers.get('www-authenticate'));
      assert.ok(!foreign.text.includes(SECRET_NAME) && !foreign.text.includes(SECRET_URL));
    });
  });

  it('User B cannot UPDATE user A\'s monitor (any field, including isActive): 404 and nothing changes', async () => {
    await withSession({}, async (s) => {
      const { id, snapshot } = await setup(s);

      for (const body of [{ name: 'Pwned' }, { url: 'https://evil.example.com' }, { isActive: false }, { intervalSeconds: 86_400 }, { timeoutMs: 1000, expectedStatus: 500 }]) {
        assertNotFound(await s.server.patchJson(`${MONITORS}/${id}`, body, bearer(s.bob.token)));
      }
      assert.deepEqual(s.server.monitorRows.get(id), snapshot, 'the stored monitor is byte-for-byte unchanged');
    });
  });

  it('User B cannot DELETE user A\'s monitor: 404 and it still exists', async () => {
    await withSession({}, async (s) => {
      const { id, snapshot } = await setup(s);

      assertNotFound(await s.server.delete(`${MONITORS}/${id}`, bearer(s.bob.token)));
      assert.deepEqual(s.server.monitorRows.get(id), snapshot);
      assert.equal((await detail(s.server, s.alice.token, id)).status, 200, 'and its owner still sees it');
    });
  });

  it('User B cannot discover user A\'s monitors through the list endpoint', async () => {
    await withSession({ monitorClock: steppingClock() }, async (s) => {
      const { id } = await setup(s);
      for (let i = 0; i < 4; i++) await createdId(s.server, s.alice.token, { name: `${SECRET_NAME}-${i}`, url: SECRET_URL });

      const res = await list(s.server, s.bob.token, '?limit=100');
      assert.deepEqual(res.body, { data: [], pagination: { limit: 100, hasMore: false, nextCursor: null } });
      assert.ok(!res.text.includes(id) && !res.text.includes(SECRET_NAME) && !res.text.includes(SECRET_URL));
    });
  });

  it('keeps users\' lists apart when both have monitors', async () => {
    await withSession({ monitorClock: steppingClock() }, async (s) => {
      const a = await createdId(s.server, s.alice.token);
      const b = await createdId(s.server, s.bob.token);
      assert.deepEqual((await list(s.server, s.alice.token)).body.data.map((m: Monitor) => m.id), [a]);
      assert.deepEqual((await list(s.server, s.bob.token)).body.data.map((m: Monitor) => m.id), [b]);
    });
  });

  it('the owner is never taken from the request: userId in query string, headers or body changes nothing', async () => {
    await withSession({ monitorClock: steppingClock() }, async (s) => {
      const { id, snapshot } = await setup(s);
      const decoys = [`userId=${s.alice.userId}`, `ownerId=${s.alice.userId}`, `user=${s.alice.userId}`];
      const decoyHeaders = { ...bearer(s.bob.token), 'x-user-id': s.alice.userId, 'x-owner-id': s.alice.userId };

      for (const query of decoys) {
        const listed = await s.server.get(`${MONITORS}?${query}`, decoyHeaders);
        assert.deepEqual(listed.body.data, [], `list ?${query}`);
        assertNotFound(await s.server.get(`${MONITORS}/${id}?${query}`, decoyHeaders));
        assertNotFound(await s.server.patchJson(`${MONITORS}/${id}?${query}`, { name: 'x', userId: s.alice.userId }, decoyHeaders));
        assertNotFound(await s.server.delete(`${MONITORS}/${id}?${query}`, decoyHeaders));
      }
      assert.deepEqual(s.server.monitorRows.get(id), snapshot);
    });
  });

  it('a user cannot create a monitor for someone else by naming them in the body', async () => {
    await withSession({}, async (s) => {
      const res = await create(s.server, s.bob.token, { ...VALID, userId: s.alice.userId });
      assert.equal(res.status, 201);
      assert.equal(s.server.monitorRows.get(res.body.monitor.id)?.userId, s.bob.userId);
      assert.equal((await list(s.server, s.alice.token)).body.data.length, 0);
    });
  });

  it('every store call is scoped to the token\'s user - checked at the service/store boundary', async () => {
    const base = createInMemoryMonitorStore();
    const owners: Array<[string, string]> = [];
    const spy: MonitorStore = {
      create: (o, d) => (owners.push(['create', o]), base.store.create(o, d)),
      list: (o, p) => (owners.push(['list', o]), base.store.list(o, p)),
      findById: (o, i) => (owners.push(['findById', o]), base.store.findById(o, i)),
      update: (o, i, p) => (owners.push(['update', o]), base.store.update(o, i, p)),
      remove: (o, i) => (owners.push(['remove', o]), base.store.remove(o, i)),
    };

    await withSession({ monitors: spy }, async (s) => {
      owners.length = 0;
      const decoy = { userId: s.bob.userId, ownerId: s.bob.userId };
      const id = (await create(s.server, s.alice.token, { ...VALID, ...decoy })).body.monitor.id as string;
      await s.server.get(`${MONITORS}?userId=${s.bob.userId}`, bearer(s.alice.token));
      await s.server.get(`${MONITORS}/${id}?userId=${s.bob.userId}`, bearer(s.alice.token));
      await s.server.patchJson(`${MONITORS}/${id}`, { name: 'n', ...decoy }, bearer(s.alice.token));
      await s.server.delete(`${MONITORS}/${id}?userId=${s.bob.userId}`, bearer(s.alice.token));

      assert.deepEqual(owners.map(([op]) => op), ['create', 'list', 'findById', 'update', 'remove']);
      assert.ok(owners.every(([, owner]) => owner === s.alice.userId), `a store call used the wrong owner: ${JSON.stringify(owners)}`);
    });
  });
});

describe('safe handling of concurrent changes and failures', () => {
  it('update and delete are single atomic store calls - no read-then-write step to race against', async () => {
    const base = createInMemoryMonitorStore();
    const calls = { findById: 0, update: 0, remove: 0 };
    const spy: MonitorStore = {
      ...base.store,
      findById: (o, i) => (calls.findById++, base.store.findById(o, i)),
      update: (o, i, p) => (calls.update++, base.store.update(o, i, p)),
      remove: (o, i) => (calls.remove++, base.store.remove(o, i)),
    };
    await withSession({ monitors: spy }, async (s) => {
      const id = await createdId(s.server, s.alice.token);
      await s.server.patchJson(`${MONITORS}/${id}`, { name: 'x' }, bearer(s.alice.token));
      await s.server.delete(`${MONITORS}/${id}`, bearer(s.alice.token));
      assert.deepEqual(calls, { findById: 0, update: 1, remove: 1 });
    });
  });

  it('ids that cannot be real ids never reach the store at all (PostgreSQL would raise an error on a NUL byte)', async () => {
    const base = createInMemoryMonitorStore();
    let storeCalls = 0;
    const count = <A extends unknown[], R>(fn: (...a: A) => R) => (...a: A): R => (storeCalls++, fn(...a));
    const spy: MonitorStore = {
      ...base.store,
      findById: count(base.store.findById),
      update: count(base.store.update),
      remove: count(base.store.remove),
    };
    await withSession({ monitors: spy }, async (s) => {
      for (const id of ['%00', 'a'.repeat(65), 'x%20y', '%27', '..%2F..']) {
        assertNotFound(await detail(s.server, s.alice.token, id));
        assertNotFound(await s.server.patchJson(`${MONITORS}/${id}`, { name: 'x' }, bearer(s.alice.token)));
        assertNotFound(await s.server.delete(`${MONITORS}/${id}`, bearer(s.alice.token)));
      }
      assert.equal(storeCalls, 0);
    });
  });

  it('a monitor deleted at the very moment of an update or delete yields a clean 404, not a 500', async () => {
    const base = createInMemoryMonitorStore();
    const racing: MonitorStore = {
      ...base.store,
      // Someone else deletes the row right before our statement runs.
      update: async (o, i, p) => (await base.store.remove(o, i), base.store.update(o, i, p)),
      remove: async (o, i) => (await base.store.remove(o, i), base.store.remove(o, i)),
    };
    await withSession({ monitors: racing }, async (s) => {
      const first = await createdId(s.server, s.alice.token);
      assertNotFound(await s.server.patchJson(`${MONITORS}/${first}`, { name: 'x' }, bearer(s.alice.token)));
      const second = await createdId(s.server, s.alice.token);
      assertNotFound(await s.server.delete(`${MONITORS}/${second}`, bearer(s.alice.token)));
    });
  });

  it('a valid token whose user no longer exists cannot create monitors: 401 TOKEN_INVALID', async () => {
    const failing: MonitorStore = {
      ...createInMemoryMonitorStore().store,
      create: async () => {
        throw new OwnerNotFoundError();
      },
    };
    await withSession({ monitors: failing }, async (s) => {
      const res = await create(s.server, s.alice.token);
      assert.equal(res.status, 401);
      assert.equal(res.body.error.code, 'TOKEN_INVALID');
    });
  });

  it('unexpected store failures become a generic 500 that leaks nothing', async () => {
    const failing: MonitorStore = {
      ...createInMemoryMonitorStore().store,
      list: async () => {
        throw new Error('connection to db.internal:5432 failed, password=hunter2');
      },
    };
    await withSession({ monitors: failing }, async (s) => {
      const original = console.error;
      const logged: string[] = [];
      console.error = (...args: unknown[]) => void logged.push(JSON.stringify(args));
      try {
        const res = await list(s.server, s.alice.token);
        assert.equal(res.status, 500);
        assert.equal(res.body.error.code, 'INTERNAL_ERROR');
        assert.ok(!res.text.includes('hunter2') && !res.text.includes('db.internal'));
        assert.ok(!logged.join('').includes('hunter2'), 'the error message must not be logged either');
      } finally {
        console.error = original;
      }
    });
  });
});
