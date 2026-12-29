import assert from 'node:assert/strict';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DEFAULT_RATE_LIMITS } from '../src/config/env.js';
import { createPasswordHasher, type PasswordHasher } from '../src/modules/auth/password.js';
import type { UserStore } from '../src/modules/auth/user.store.js';
import {
  PASSWORD,
  TEST_ARGON2,
  captureConsole,
  createInMemoryUserStore,
  createTestConfig,
  startTestServer,
  type ApiResponse,
  type TestServer,
  type TestServerOptions,
} from './helpers.js';

const LOGIN = '/api/auth/login';
const REGISTER = '/api/auth/register';
const ME = '/api/auth/me';

const LOGIN_MAX = 3;
const REGISTER_MAX = 2;
const WINDOW_MS = 60_000;
const WINDOW_SECONDS = WINDOW_MS / 1000;

/** A second client address on the loopback interface, to act as "another user". */
const SECOND_CLIENT_ADDRESS = '127.0.0.2';
const SECOND_CLIENT_USABLE = await canUseAsClientAddress(SECOND_CLIENT_ADDRESS);

const LOGIN_LIMITED = {
  error: { code: 'RATE_LIMITED', message: 'Too many login attempts. Please try again later.' },
};
const REGISTER_LIMITED = {
  error: { code: 'RATE_LIMITED', message: 'Too many registration attempts. Please try again later.' },
};

/** Small limits so the tests can reach them in a few requests. */
const tightLimits = () =>
  createTestConfig(
    {},
    {
      login: { windowMs: WINDOW_MS, max: LOGIN_MAX },
      register: { windowMs: WINDOW_MS, max: REGISTER_MAX },
    },
  );

async function withServer<T>(options: TestServerOptions, fn: (server: TestServer) => Promise<T>): Promise<T> {
  const server = await startTestServer(options);
  try {
    return await fn(server);
  } finally {
    await server.close();
  }
}

const withTightServer = <T>(fn: (server: TestServer) => Promise<T>) => withServer({ config: tightLimits() }, fn);

/** A login that fails with 401 (the e-mail is not registered) - the cheapest way to use up the login budget. */
const failedLogin = (server: TestServer, headers: Record<string, string> = {}) =>
  server.postJson(LOGIN, { email: 'nobody@example.com', password: 'wrong password 123' }, headers);

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

function assertRateLimited(res: ApiResponse, expectedBody: unknown, limit: number) {
  assert.equal(res.status, 429);
  assert.deepEqual(res.body, expectedBody);
  assert.match(res.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(res.headers.get('cache-control'), 'no-store', 'a 429 must never be cached');

  const retryAfter = res.headers.get('retry-after');
  assert.match(retryAfter ?? '', /^\d+$/, 'Retry-After must be a whole number of seconds');
  assert.ok(Number(retryAfter) >= 1 && Number(retryAfter) <= WINDOW_SECONDS, `Retry-After out of range: ${retryAfter}`);

  assert.equal(res.headers.get('ratelimit-limit'), String(limit));
  assert.equal(res.headers.get('ratelimit-remaining'), '0');
}

describe('rate limiting: POST /api/auth/login', () => {
  it('allows exactly `max` requests per window, then answers 429 in the standard error shape', async () => {
    await withTightServer(async (server) => {
      for (let attempt = 1; attempt <= LOGIN_MAX; attempt++) {
        assert.equal((await failedLogin(server)).status, 401, `attempt ${attempt} must still be processed`);
      }

      assertRateLimited(await failedLogin(server), LOGIN_LIMITED, LOGIN_MAX);
      assertRateLimited(await failedLogin(server), LOGIN_LIMITED, LOGIN_MAX); // and it stays blocked
    });
  });

  it('counts successful logins too, so a correct password does not bypass the limit', async () => {
    // Every login costs one Argon2 verification, successful or not, so all of them must count.
    await withTightServer(async (server) => {
      await server.register();
      const credentials = { email: 'alice@example.com', password: PASSWORD };

      for (let attempt = 1; attempt <= LOGIN_MAX; attempt++) {
        assert.equal((await server.postJson(LOGIN, credentials)).status, 200);
      }

      const blocked = await server.postJson(LOGIN, credentials);
      assertRateLimited(blocked, LOGIN_LIMITED, LOGIN_MAX);
      assert.ok(!blocked.text.includes('accessToken'), 'a throttled login must not hand out a token');
    });
  });

  it('throttles invalid requests too, because the limiter runs before validation', async () => {
    await withTightServer(async (server) => {
      for (let attempt = 1; attempt <= LOGIN_MAX; attempt++) {
        assert.equal((await server.postJson(LOGIN, { email: 'not-an-email' })).status, 400);
      }
      assert.equal((await failedLogin(server)).status, 429);
    });
  });

  it('sends RateLimit headers on every response, and Retry-After only when blocking', async () => {
    await withTightServer(async (server) => {
      for (let attempt = 1; attempt <= LOGIN_MAX; attempt++) {
        const res = await failedLogin(server);
        assert.equal(res.headers.get('ratelimit-limit'), String(LOGIN_MAX));
        assert.equal(res.headers.get('ratelimit-remaining'), String(LOGIN_MAX - attempt));
        assert.equal(res.headers.get('ratelimit-policy'), `${LOGIN_MAX};w=${WINDOW_SECONDS}`);
        const reset = Number(res.headers.get('ratelimit-reset'));
        assert.ok(Number.isInteger(reset) && reset >= 1 && reset <= WINDOW_SECONDS, `bad RateLimit-Reset: ${reset}`);
        assert.equal(res.headers.get('retry-after'), null, 'Retry-After is only for blocked requests');
        assert.equal(res.headers.get('x-ratelimit-limit'), null, 'legacy X-RateLimit-* headers are switched off');
        assert.equal(res.headers.get('x-ratelimit-remaining'), null);
      }
    });
  });

  it('starts a new window after the old one expires', async () => {
    const windowMs = 1500;
    const config = createTestConfig({}, { login: { windowMs, max: 2 } });

    await withServer({ config }, async (server) => {
      const windowStart = Date.now();
      assert.equal((await failedLogin(server)).status, 401);
      assert.equal((await failedLogin(server)).status, 401);
      const blocked = await failedLogin(server);
      assert.equal(blocked.status, 429);
      assert.ok(Date.now() - windowStart < windowMs, 'test setup: the three requests must fall in one window');

      await sleep(windowStart + windowMs + 300 - Date.now());

      const afterReset = await failedLogin(server);
      assert.equal(afterReset.status, 401, 'requests are accepted again once the window has passed');
      assert.equal(afterReset.headers.get('ratelimit-remaining'), '1', 'and the counter started again from zero');
    });
  });
});

describe('rate limiting: POST /api/auth/register', () => {
  it('allows exactly `max` requests per window (duplicates included), then answers 429', async () => {
    await withTightServer(async (server) => {
      assert.equal((await server.register()).status, 201);
      assert.equal((await server.register()).status, 409, 'a duplicate is processed, and it counts');

      assertRateLimited(await server.register(), REGISTER_LIMITED, REGISTER_MAX);
      assertRateLimited(await server.register({ email: 'someone.else@example.com' }), REGISTER_LIMITED, REGISTER_MAX);
      assert.equal(server.users.size, 1, 'nothing was created while blocked');
    });
  });

  it('throttles invalid requests too, because the limiter runs before validation', async () => {
    await withTightServer(async (server) => {
      for (let attempt = 1; attempt <= REGISTER_MAX; attempt++) {
        assert.equal((await server.register({ password: 'short' })).status, 400);
      }
      assert.equal((await server.register()).status, 429);
      assert.equal(server.users.size, 0);
    });
  });

  it('sends RateLimit headers describing the registration policy', async () => {
    await withTightServer(async (server) => {
      const res = await server.register();
      assert.equal(res.status, 201);
      assert.equal(res.headers.get('ratelimit-limit'), String(REGISTER_MAX));
      assert.equal(res.headers.get('ratelimit-remaining'), String(REGISTER_MAX - 1));
      assert.equal(res.headers.get('ratelimit-policy'), `${REGISTER_MAX};w=${WINDOW_SECONDS}`);
    });
  });
});

describe('rate limiting: isolation and scope', () => {
  it('keeps login and registration counters separate, in both directions', async () => {
    await withTightServer(async (server) => {
      for (let i = 0; i < LOGIN_MAX; i++) await failedLogin(server);
      assert.equal((await failedLogin(server)).status, 429, 'test setup: login is exhausted');
      assert.equal((await server.register()).status, 201, 'registration is unaffected by an exhausted login limit');
    });

    await withTightServer(async (server) => {
      for (let i = 0; i < REGISTER_MAX; i++) await server.register({ password: 'short' });
      assert.equal((await server.register()).status, 429, 'test setup: registration is exhausted');
      assert.equal((await failedLogin(server)).status, 401, 'login is unaffected by an exhausted registration limit');
    });
  });

  it('does not limit GET /api/auth/me or the health endpoints', async () => {
    await withTightServer(async (server) => {
      const { token } = await server.loginAs(); // uses 1 registration and 1 login
      // Spend more than the remaining budget of both limits, then prove that both really are exhausted.
      for (let i = 0; i < LOGIN_MAX; i++) await failedLogin(server);
      for (let i = 0; i < REGISTER_MAX; i++) await server.register();
      assert.equal((await failedLogin(server)).status, 429, 'test setup: login is exhausted');
      assert.equal((await server.register()).status, 429, 'test setup: registration is exhausted');

      for (let i = 0; i < (LOGIN_MAX + REGISTER_MAX) * 3; i++) {
        const me = await server.get(ME, bearer(token));
        assert.equal(me.status, 200);
        assert.equal(me.headers.get('ratelimit-limit'), null, '/me carries no rate-limit headers');
        assert.equal((await server.get('/health')).status, 200);
        assert.equal((await server.get('/health/db')).status, 200);
      }
    });
  });

  it('does not share counters between app instances (limiters are created per app)', async () => {
    await withTightServer(async (first) => {
      for (let i = 0; i < LOGIN_MAX; i++) await failedLogin(first);
      assert.equal((await failedLogin(first)).status, 429);

      await withTightServer(async (second) => {
        assert.equal((await failedLogin(second)).status, 401, 'a new app starts with empty counters');
      });
    });
  });

  // If the OS cannot use a second loopback address the runner reports this test as SKIPPED
  // (with the reason) - it is never counted as passed.
  it(
    'counts per client address: a blocked client does not block another one',
    {
      skip: SECOND_CLIENT_USABLE ? false : `this OS cannot use ${SECOND_CLIENT_ADDRESS} as a client address`,
    },
    async () => {
      await withTightServer(async (server) => {
        for (let i = 0; i < LOGIN_MAX; i++) await failedLogin(server);
        assert.equal((await failedLogin(server)).status, 429, 'test setup: 127.0.0.1 is blocked');

        for (let attempt = 1; attempt <= LOGIN_MAX; attempt++) {
          assert.equal(await statusFrom(server, SECOND_CLIENT_ADDRESS), 401, `second client, attempt ${attempt}`);
        }
        assert.equal(
          await statusFrom(server, SECOND_CLIENT_ADDRESS),
          429,
          'the second client has its own, separate budget',
        );
        assert.equal((await failedLogin(server)).status, 429, 'and the first client is still blocked');
      });
    },
  );

  it('cannot be evaded by sending a spoofed X-Forwarded-For / X-Real-IP header', async () => {
    await withTightServer(async (server) => {
      const { output } = await captureConsole(async () => {
        for (let i = 0; i < LOGIN_MAX; i++) {
          const res = await failedLogin(server, { 'x-forwarded-for': `203.0.113.${10 + i}`, 'x-real-ip': `198.51.100.${i}` });
          assert.equal(res.status, 401);
        }
        for (let i = 0; i < 5; i++) {
          const res = await failedLogin(server, { 'x-forwarded-for': `203.0.113.${200 + i}`, 'x-real-ip': `198.51.100.${200 + i}` });
          assert.equal(res.status, 429, 'a fresh forwarded address must not give a fresh counter');
        }
      });

      // The library may warn (once per limiter) that a proxy header arrived while `trust proxy` is off.
      // That warning must neither repeat per request (log flooding) nor echo the client-supplied value.
      assert.ok((output.match(/ERR_ERL_UNEXPECTED_X_FORWARDED_FOR/g) ?? []).length <= 2, 'warning repeated');
      assert.ok(!/203\.0\.113\.|198\.51\.100\./.test(output), 'spoofed header value found in the logs');
    });
  });
});

describe('rate limiting: no extra work, no leaks', () => {
  it('does no password hashing and no database access for a throttled request', async () => {
    const realHasher = createPasswordHasher(TEST_ARGON2);
    const memory = createInMemoryUserStore();
    const calls = { hash: 0, verify: 0, verifyDummy: 0, create: 0, findByEmail: 0, findById: 0 };

    const hasher: PasswordHasher = {
      hash: (...args) => (calls.hash++, realHasher.hash(...args)),
      verify: (...args) => (calls.verify++, realHasher.verify(...args)),
      verifyDummy: (...args) => (calls.verifyDummy++, realHasher.verifyDummy(...args)),
    };
    const store: UserStore = {
      create: (...args) => (calls.create++, memory.store.create(...args)),
      findByEmail: (...args) => (calls.findByEmail++, memory.store.findByEmail(...args)),
      findById: (...args) => (calls.findById++, memory.store.findById(...args)),
    };

    await withServer({ config: tightLimits(), passwordHasher: hasher, store }, async (server) => {
      for (let i = 0; i < REGISTER_MAX; i++) await server.register();
      for (let i = 0; i < LOGIN_MAX; i++) await server.postJson(LOGIN, { email: 'alice@example.com', password: PASSWORD });
      assert.ok(calls.hash > 0 && calls.verify > 0 && calls.findByEmail > 0, 'test setup: allowed requests do the work');

      const before = { ...calls };
      for (let i = 0; i < 5; i++) {
        assert.equal((await server.postJson(LOGIN, { email: 'alice@example.com', password: PASSWORD })).status, 429);
        assert.equal((await server.register({ email: `extra${i}@example.com` })).status, 429);
      }
      assert.deepEqual(calls, before, 'throttled requests must not reach the password hasher or the user store');
    });
  });

  it('never echoes credentials in a 429, and never logs them', async () => {
    const email = 'throttled.person@example.com';
    const password = 'Unique-Throttled-Passw0rd-9187';

    await withTightServer(async (server) => {
      const throttled: ApiResponse[] = [];
      const { output } = await captureConsole(async () => {
        for (let i = 0; i < LOGIN_MAX + 2; i++) {
          const res = await server.postJson(LOGIN, { email, password });
          if (res.status === 429) throttled.push(res);
        }
        for (let i = 0; i < REGISTER_MAX + 2; i++) {
          const res = await server.register({ email, password });
          if (res.status === 429) throttled.push(res);
        }
      });

      assert.equal(throttled.length, 4, 'test setup: both endpoints produced 429 responses');
      for (const res of throttled) {
        const everything = res.text + JSON.stringify([...res.headers.entries()]);
        assert.ok(!everything.includes(password) && !everything.includes(email), '429 response echoes credentials');
      }
      assert.ok(!output.includes(password) && !output.includes(email), 'credentials found in console output');
    });
  });
});

describe('rate limiting: normal use under the real default limits', () => {
  it('lets a normal register -> login -> /me journey through and reports the default policies', async () => {
    await withServer({ config: createTestConfig({}, DEFAULT_RATE_LIMITS) }, async (server) => {
      const registered = await server.register();
      assert.equal(registered.status, 201);
      assert.equal(registered.headers.get('ratelimit-limit'), '5');
      assert.equal(registered.headers.get('ratelimit-policy'), '5;w=3600');

      const login = await server.postJson(LOGIN, { email: 'alice@example.com', password: PASSWORD });
      assert.equal(login.status, 200);
      assert.equal(login.headers.get('ratelimit-limit'), '10');
      assert.equal(login.headers.get('ratelimit-policy'), '10;w=900');

      const me = await server.get(ME, bearer(login.body.accessToken));
      assert.equal(me.status, 200);
      assert.equal(me.body.user.email, 'alice@example.com');
    });
  });
});

// --- helpers that need real sockets --------------------------------------------------------

/** True if this OS lets us bind a listening socket on `address` (used to prove we can also send from it). */
function canUseAsClientAddress(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, address, () => probe.close(() => resolve(true)));
  });
}

/** Sends a failing login from a specific local (client) address and returns the HTTP status. */
function statusFrom(server: TestServer, localAddress: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = new URL(LOGIN, server.baseUrl);
    const payload = JSON.stringify({ email: 'nobody@example.com', password: 'wrong password 123' });
    const req = request(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        localAddress,
        agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}
