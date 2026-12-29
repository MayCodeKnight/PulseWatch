import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { SignJWT, decodeJwt, decodeProtectedHeader } from 'jose';
import type { AppConfig } from '../src/config/env.js';
import { createPasswordHasher, type PasswordHasher } from '../src/modules/auth/password.js';
import { DuplicateEmailError, type UserStore } from '../src/modules/auth/user.store.js';
import {
  PASSWORD,
  TEST_ARGON2,
  captureConsole,
  createInMemoryUserStore,
  startTestServer,
  type ApiResponse,
  type TestServer,
} from './helpers.js';

/** A response must never contain password material, whatever else it contains. */
function assertNoPasswordMaterial(res: ApiResponse, ...extraSecrets: string[]) {
  for (const forbidden of ['passwordHash', 'password_hash', '$argon2', PASSWORD, ...extraSecrets]) {
    assert.ok(!res.text.includes(forbidden), `response must not contain "${forbidden.slice(0, 12)}..."`);
  }
}

const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

interface ForgeOptions {
  /**
   * Required on purpose. Forged tokens must name a user who really exists: otherwise a 401 could
   * come from "user not found" instead of from the token check, and a server that wrongly accepted
   * the bad token would still pass the test.
   */
  sub: string | null;
  secret?: string;
  alg?: string;
  issuer?: string;
  audience?: string;
  /** Absolute expiry (epoch seconds); `null` omits the claim entirely. */
  exp?: number | null;
}

/** Builds a token the way an attacker (or a buggy client) might: signed by us, with something wrong. */
async function forgeToken(config: AppConfig, options: ForgeOptions): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT({})
    .setProtectedHeader({ alg: options.alg ?? 'HS256', typ: 'JWT' })
    .setIssuer(options.issuer ?? config.jwt.issuer)
    .setAudience(options.audience ?? config.jwt.audience)
    .setIssuedAt(now);
  if (options.sub !== null) jwt.setSubject(options.sub);
  if (options.exp !== null) jwt.setExpirationTime(options.exp ?? now + 3600);
  return jwt.sign(new TextEncoder().encode(options.secret ?? config.jwt.secret));
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe('POST /api/auth/register', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await startTestServer();
  });
  afterEach(() => server.close());

  it('creates the user, normalises input and returns only safe fields', async () => {
    const res = await server.register({ name: '  Alice Example  ', email: '  Alice@Example.COM ' });

    assert.equal(res.status, 201);
    assert.deepEqual(Object.keys(res.body), ['user']);
    assert.deepEqual(Object.keys(res.body.user).sort(), ['createdAt', 'email', 'id', 'name']);
    assert.equal(res.body.user.name, 'Alice Example'); // trimmed
    assert.equal(res.body.user.email, 'alice@example.com'); // trimmed + lower-cased
    assert.ok(!Number.isNaN(Date.parse(res.body.user.createdAt)));
    assertNoPasswordMaterial(res);

    // What was stored: an Argon2id hash, never the plain password.
    const stored = server.users.get(res.body.user.id);
    assert.ok(stored);
    assert.match(stored.passwordHash, /^\$argon2id\$v=19\$/);
    assert.notEqual(stored.passwordHash, PASSWORD);
    assert.ok(!stored.passwordHash.includes(PASSWORD));
  });

  it('ignores client-supplied id / passwordHash / unknown fields (no mass assignment)', async () => {
    const res = await server.register({ id: 'attacker-chosen-id', passwordHash: 'attacker-hash', role: 'admin' });

    assert.equal(res.status, 201);
    assert.notEqual(res.body.user.id, 'attacker-chosen-id');
    assert.equal(res.body.user.role, undefined);
    const stored = [...server.users.values()][0]!;
    assert.match(stored.passwordHash, /^\$argon2id\$/);
    assert.notEqual(stored.passwordHash, 'attacker-hash');
  });

  it('rejects a duplicate email with 409 - also when case or whitespace differ', async () => {
    assert.equal((await server.register()).status, 201);

    for (const email of ['alice@example.com', 'ALICE@EXAMPLE.COM', '  Alice@Example.com  ']) {
      const res = await server.register({ email });
      assert.equal(res.status, 409, `email ${JSON.stringify(email)}`);
      assert.equal(res.body.error.code, 'EMAIL_ALREADY_REGISTERED');
      assertNoPasswordMaterial(res);
    }
    assert.equal(server.users.size, 1);
  });

  it('maps a database unique-constraint race to 409 as well', async () => {
    // Simulates two simultaneous registrations: the "is it free?" check passes for both
    // but the database's unique index rejects the second insert.
    const racingStore: UserStore = {
      ...server.store,
      create: async () => {
        throw new DuplicateEmailError();
      },
    };
    const raced = await startTestServer({ store: racingStore });
    try {
      assert.equal((await raced.register()).status, 409);
    } finally {
      await raced.close();
    }
  });

  const invalidBodies: Array<[string, Record<string, unknown>]> = [
    ['missing name', { name: undefined }],
    ['blank name', { name: '   ' }],
    ['name too long', { name: 'x'.repeat(101) }],
    ['name is not a string', { name: 42 }],
    ['missing email', { email: undefined }],
    ['malformed email', { email: 'not-an-email' }],
    ['email without domain', { email: 'alice@' }],
    ['email too long', { email: `${'a'.repeat(250)}@example.com` }],
    ['missing password', { password: undefined }],
    ['password too short', { password: 'short-pass1' }],
    ['password too long', { password: 'p'.repeat(129) }],
    ['password is not a string', { password: 123456789012 }],
  ];
  for (const [label, overrides] of invalidBodies) {
    it(`rejects invalid input with 400: ${label}`, async () => {
      const res = await server.register(overrides);

      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.ok(Array.isArray(res.body.error.details) && res.body.error.details.length > 0);
      assert.equal(server.users.size, 0);
      assertNoPasswordMaterial(res);
    });
  }

  it('rejects an empty body, a non-object body and a missing JSON content type with 400', async () => {
    // [body, expected error code]. Top-level JSON primitives are refused by the JSON parser
    // itself (strict mode) before validation runs; everything else reaches the Zod schema.
    const cases: Array<[unknown, string]> = [
      [undefined, 'VALIDATION_ERROR'], // no body at all
      [[], 'VALIDATION_ERROR'],
      [null, 'INVALID_JSON'],
      ['text', 'INVALID_JSON'],
      [7, 'INVALID_JSON'],
    ];
    for (const [body, code] of cases) {
      const res = await server.postJson('/api/auth/register', body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.body.error.code, code, JSON.stringify(body));
    }
    const form = await server.postRaw('/api/auth/register', 'email=a%40b.co&password=x', 'application/x-www-form-urlencoded');
    assert.equal(form.status, 400);
    assert.equal(server.users.size, 0);
  });

  it('answers malformed JSON with a generic 400 that does not echo the submitted text', async () => {
    const res = await server.postRaw('/api/auth/register', '{"password": "SuperSecretValue123456', 'application/json');

    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_JSON');
    assert.ok(!res.text.includes('SuperSecretValue'));
  });

  it('rejects oversized bodies with 413', async () => {
    const res = await server.postJson('/api/auth/register', { name: 'x'.repeat(40_000), email: 'a@b.co', password: PASSWORD });
    assert.equal(res.status, 413);
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE');
  });

  it('never returns password data even if the store hands back more than it should', async () => {
    const leakyStore: UserStore = {
      ...server.store,
      create: async (user) =>
        ({ id: 'u1', name: user.name, email: user.email, createdAt: new Date(), passwordHash: user.passwordHash }) as never,
    };
    const leaky = await startTestServer({ store: leakyStore });
    try {
      const res = await leaky.register();
      assert.equal(res.status, 201);
      assertNoPasswordMaterial(res);
    } finally {
      await leaky.close();
    }
  });
});

describe('POST /api/auth/login', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await startTestServer();
    assert.equal((await server.register()).status, 201);
  });
  afterEach(() => server.close());

  it('returns a signed JWT with the expected claims and a safe user profile', async () => {
    const res = await server.postJson('/api/auth/login', { email: 'alice@example.com', password: PASSWORD });

    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.body.tokenType, 'Bearer');
    assert.equal(res.body.expiresIn, 3600);
    assert.equal(res.body.user.email, 'alice@example.com');
    assert.deepEqual(Object.keys(res.body.user).sort(), ['createdAt', 'email', 'id', 'name']);
    assertNoPasswordMaterial(res);

    const token: string = res.body.accessToken;
    assert.equal(token.split('.').length, 3);
    assert.deepEqual(decodeProtectedHeader(token), { alg: 'HS256', typ: 'JWT' });

    const claims = decodeJwt(token);
    assert.equal(claims.sub, res.body.user.id);
    assert.equal(claims.iss, server.config.jwt.issuer);
    assert.equal(claims.aud, server.config.jwt.audience);
    assert.equal(claims.exp! - claims.iat!, 3600);
    // A JWT is only signed, not encrypted: it must carry nothing sensitive.
    assert.deepEqual(Object.keys(claims).sort(), ['aud', 'exp', 'iat', 'iss', 'sub']);
  });

  it('finds the user by normalised email', async () => {
    const res = await server.postJson('/api/auth/login', { email: '  ALICE@Example.com ', password: PASSWORD });
    assert.equal(res.status, 200);
  });

  it('rejects a wrong password with a generic 401 and no token', async () => {
    const res = await server.postJson('/api/auth/login', { email: 'alice@example.com', password: 'wrong password 123' });

    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    assert.equal(res.body.accessToken, undefined);
    assertNoPasswordMaterial(res);
  });

  it('rejects an unknown email with exactly the same response as a wrong password', async () => {
    const wrongPassword = await server.postJson('/api/auth/login', { email: 'alice@example.com', password: 'wrong password 123' });
    const unknownEmail = await server.postJson('/api/auth/login', { email: 'nobody@example.com', password: PASSWORD });

    assert.equal(unknownEmail.status, 401);
    assert.equal(unknownEmail.status, wrongPassword.status);
    assert.deepEqual(unknownEmail.body, wrongPassword.body); // identical - no way to tell them apart
    assert.equal(unknownEmail.text, wrongPassword.text);
  });

  it('does the same Argon2 work whether or not the email exists (timing-attack defence)', async () => {
    const real = createPasswordHasher(TEST_ARGON2);
    const calls = { verify: 0, verifyDummy: 0 };
    const counting: PasswordHasher = {
      hash: real.hash,
      verify: (...args) => (calls.verify++, real.verify(...args)),
      verifyDummy: (...args) => (calls.verifyDummy++, real.verifyDummy(...args)),
    };
    const counted = await startTestServer({ passwordHasher: counting });
    try {
      await counted.register();
      calls.verify = calls.verifyDummy = 0;

      await counted.postJson('/api/auth/login', { email: 'alice@example.com', password: 'wrong password 123' });
      assert.deepEqual(calls, { verify: 1, verifyDummy: 0 });

      calls.verify = calls.verifyDummy = 0;
      await counted.postJson('/api/auth/login', { email: 'nobody@example.com', password: 'wrong password 123' });
      assert.deepEqual(calls, { verify: 0, verifyDummy: 1 });
    } finally {
      await counted.close();
    }
  });

  const invalidLogins: Array<[string, Record<string, unknown>]> = [
    ['missing email', { password: PASSWORD }],
    ['malformed email', { email: 'nope', password: PASSWORD }],
    ['missing password', { email: 'alice@example.com' }],
    ['empty password', { email: 'alice@example.com', password: '' }],
    ['password too long', { email: 'alice@example.com', password: 'p'.repeat(129) }],
    ['non-string password', { email: 'alice@example.com', password: { $ne: null } }],
  ];
  for (const [label, body] of invalidLogins) {
    it(`rejects invalid input with 400: ${label}`, async () => {
      const res = await server.postJson('/api/auth/login', body);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'VALIDATION_ERROR');
      assert.equal(res.body.accessToken, undefined);
    });
  }

  it('ignores a user id supplied in the request body', async () => {
    const other = await server.register({ email: 'bob@example.com', name: 'Bob' });
    const res = await server.postJson('/api/auth/login', {
      email: 'alice@example.com',
      password: PASSWORD,
      id: other.body.user.id,
      userId: other.body.user.id,
    });
    assert.equal(res.status, 200);
    assert.notEqual(res.body.user.id, other.body.user.id);
    assert.equal(decodeJwt(res.body.accessToken).sub, res.body.user.id);
  });
});

describe('GET /api/auth/me', () => {
  let server: TestServer;
  let alice: { token: string; userId: string };
  beforeEach(async () => {
    server = await startTestServer();
    alice = await server.loginAs(); // a real user that forged tokens can claim to be
  });
  afterEach(() => server.close());

  it('control: a correctly built token for a real user IS accepted (so every rejection below is due to its one defect)', async () => {
    const res = await server.get('/api/auth/me', bearer(await forgeToken(server.config, { sub: alice.userId })));
    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, alice.userId);
  });

  it('returns the safe profile of the user the token belongs to', async () => {
    const { token, userId } = await server.loginAs();
    const res = await server.get('/api/auth/me', bearer(token));

    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, userId);
    assert.equal(res.body.user.email, 'alice@example.com');
    assert.equal(res.body.user.name, 'Alice Example');
    assert.deepEqual(Object.keys(res.body.user).sort(), ['createdAt', 'email', 'id', 'name']);
    assertNoPasswordMaterial(res, token);
  });

  it('accepts the Bearer scheme case-insensitively', async () => {
    const { token } = await server.loginAs();
    const res = await server.get('/api/auth/me', { authorization: `bearer ${token}` });
    assert.equal(res.status, 200);
  });

  it('identifies the caller only by the token - ids in query, headers or body are ignored', async () => {
    const alice = await server.loginAs('alice@example.com');
    const bob = await server.loginAs('bob@example.com');

    const res = await server.get(`/api/auth/me?userId=${bob.userId}&id=${bob.userId}`, {
      ...bearer(alice.token),
      'x-user-id': bob.userId,
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.id, alice.userId);
  });

  it('rejects a request without a token (401 + WWW-Authenticate challenge)', async () => {
    const res = await server.get('/api/auth/me');

    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'AUTH_REQUIRED');
    assert.match(res.headers.get('www-authenticate') ?? '', /^Bearer/);
  });

  for (const header of ['Bearer', 'Bearer ', 'Basic dXNlcjpwYXNz', 'Token abc.def.ghi', 'Bearer a b', 'Bearer not!a!jwt', 'abc.def.ghi']) {
    it(`rejects a malformed Authorization header: ${JSON.stringify(header)}`, async () => {
      const res = await server.get('/api/auth/me', { authorization: header });
      assert.equal(res.status, 401);
      assert.ok(['AUTH_REQUIRED', 'TOKEN_INVALID'].includes(res.body.error.code));
    });
  }

  it('rejects a garbage token', async () => {
    const res = await server.get('/api/auth/me', bearer('abc.def.ghi'));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects an expired token with TOKEN_EXPIRED', async () => {
    const expired = await forgeToken(server.config, { sub: alice.userId, exp: Math.floor(Date.now() / 1000) - 60 });
    const res = await server.get('/api/auth/me', bearer(expired));

    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_EXPIRED');
    assert.match(res.headers.get('www-authenticate') ?? '', /invalid_token/);
  });

  it('rejects a token signed with a different secret', async () => {
    const forged = await forgeToken(server.config, { sub: alice.userId, secret: 'a-completely-different-secret-value-0123456789' });
    const res = await server.get('/api/auth/me', bearer(forged));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects a token whose payload was tampered with (signature no longer matches)', async () => {
    const { token } = await server.loginAs('alice@example.com');
    const victim = await server.loginAs('bob@example.com');
    const [header, payload, signature] = token.split('.') as [string, string, string];
    const tamperedPayload = Buffer.from(JSON.stringify({ ...decodeJwt(token), sub: victim.userId })).toString('base64url');
    assert.notEqual(tamperedPayload, payload);

    const res = await server.get('/api/auth/me', bearer(`${header}.${tamperedPayload}.${signature}`));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects a token whose signature was altered', async () => {
    const [header, payload, signature] = alice.token.split('.') as [string, string, string];
    // Change the FIRST signature character: all 6 of its bits are real signature bits. (Changing
    // only the last character can leave the decoded bytes identical, because it carries 2 unused
    // padding bits - that is a different spelling of the same signature, not a forgery.)
    const altered = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);

    const res = await server.get('/api/auth/me', bearer(`${header}.${payload}.${altered}`));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects an unsigned token (alg "none")', async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = { sub: alice.userId, iss: server.config.jwt.issuer, aud: server.config.jwt.audience, iat: now, exp: now + 3600 };
    const unsigned = `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url(claims)}.`;

    const res = await server.get('/api/auth/me', bearer(unsigned));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects a token using a different HMAC algorithm even with the correct secret', async () => {
    const hs512 = await forgeToken(server.config, { sub: alice.userId, alg: 'HS512' });
    const res = await server.get('/api/auth/me', bearer(hs512));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('rejects tokens with the wrong issuer or audience', async () => {
    for (const options of [
      { sub: alice.userId, issuer: 'someone-else' },
      { sub: alice.userId, audience: 'another-service' },
    ]) {
      const res = await server.get('/api/auth/me', bearer(await forgeToken(server.config, options)));
      assert.equal(res.status, 401, JSON.stringify(options));
    }
  });

  it('rejects tokens that never expire or have no subject', async () => {
    for (const options of [{ sub: alice.userId, exp: null }, { sub: null }]) {
      const res = await server.get('/api/auth/me', bearer(await forgeToken(server.config, options)));
      assert.equal(res.status, 401, JSON.stringify(options));
    }
  });

  it('rejects a validly signed token whose user no longer exists', async () => {
    const { token, userId } = await server.loginAs();
    server.users.delete(userId);

    const res = await server.get('/api/auth/me', bearer(token));
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'TOKEN_INVALID');
  });

  it('does not echo a rejected token back to the client', async () => {
    const forged = await forgeToken(server.config, { sub: alice.userId, secret: 'a-completely-different-secret-value-0123456789' });
    const res = await server.get('/api/auth/me', bearer(forged));
    assert.ok(!res.text.includes(forged));
  });
});

describe('error handling and logging', () => {
  it('turns unexpected failures into a generic 500 without leaking internals', async () => {
    const secretDetail = 'password authentication failed for user "pulse" at postgres://pulse:hunter2@db.internal:5432/pulsewatch';
    const failingStore: UserStore = {
      ...createInMemoryUserStore().store,
      create: async () => {
        throw new Error(secretDetail);
      },
    };
    const server = await startTestServer({ store: failingStore });
    try {
      const { result: res, output } = await captureConsole(() => server.register());

      assert.equal(res.status, 500);
      assert.equal(res.body.error.code, 'INTERNAL_ERROR');
      assert.ok(!res.text.includes('postgres://') && !res.text.includes('hunter2'));
      assert.ok(!output.includes('postgres://') && !output.includes('hunter2'), 'internal details must not be logged either');
    } finally {
      await server.close();
    }
  });

  it('never writes passwords, password hashes or tokens to the console', async () => {
    const server = await startTestServer();
    let storedHash = '';
    let token = '';
    try {
      const { output } = await captureConsole(async () => {
        const registered = await server.register();
        await server.register(); // duplicate
        await server.register({ password: 'x' }); // invalid
        const login = await server.postJson('/api/auth/login', { email: 'alice@example.com', password: PASSWORD });
        await server.postJson('/api/auth/login', { email: 'alice@example.com', password: 'wrong password 123' });
        token = login.body.accessToken;
        storedHash = server.users.get(registered.body.user.id)!.passwordHash;
        await server.get('/api/auth/me', bearer(token));
        await server.get('/api/auth/me', bearer(token.slice(0, -4) + 'AAAA')); // broken signature
      });

      assert.ok(storedHash.startsWith('$argon2id$') && token.split('.').length === 3, 'test setup produced real secrets');
      for (const secret of [PASSWORD, 'wrong password 123', storedHash, token]) {
        assert.ok(!output.includes(secret), 'secret material found in console output');
      }
    } finally {
      await server.close();
    }
  });

  it('answers unknown routes with a JSON 404', async () => {
    const server = await startTestServer();
    try {
      const res = await server.get('/api/auth/does-not-exist');
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, 'NOT_FOUND');
    } finally {
      await server.close();
    }
  });
});

describe('existing health endpoints (regression)', () => {
  it('GET /health returns 200', async () => {
    const server = await startTestServer();
    try {
      const res = await server.get('/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.status, 'ok');
      assert.equal(res.body.service, 'pulsewatch-api');
    } finally {
      await server.close();
    }
  });

  it('GET /health/db returns 200 when the database answers and 503 when it does not', async () => {
    let healthy = true;
    const server = await startTestServer({
      checkDatabase: async () => {
        if (!healthy) throw new Error('connection refused');
      },
    });
    try {
      const up = await server.get('/health/db');
      assert.equal(up.status, 200);
      assert.deepEqual([up.body.status, up.body.database], ['ok', 'connected']);

      healthy = false;
      const { result: down } = await captureConsole(() => server.get('/health/db'));
      assert.equal(down.status, 503);
      assert.deepEqual(down.body, { status: 'error', database: 'disconnected' });
    } finally {
      await server.close();
    }
  });
});
