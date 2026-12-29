import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, DEFAULT_RATE_LIMITS, MIN_JWT_SECRET_LENGTH, loadConfig } from '../src/config/env.js';

const SECRET = 'x'.repeat(MIN_JWT_SECRET_LENGTH);

describe('loadConfig', () => {
  it('accepts a valid secret and applies safe defaults', () => {
    const config = loadConfig({ JWT_SECRET: SECRET });

    assert.deepEqual(config.jwt, {
      secret: SECRET,
      issuer: 'pulsewatch-api',
      audience: 'pulsewatch-clients',
      expiresInSeconds: 3600,
    });
  });

  it('reads optional overrides from the environment', () => {
    const config = loadConfig({
      JWT_SECRET: SECRET,
      JWT_ISSUER: 'my-issuer',
      JWT_AUDIENCE: 'my-audience',
      JWT_EXPIRES_IN_SECONDS: '900',
    });

    assert.equal(config.jwt.issuer, 'my-issuer');
    assert.equal(config.jwt.audience, 'my-audience');
    assert.equal(config.jwt.expiresInSeconds, 900);
  });

  it('fails closed when JWT_SECRET is missing, empty or too short', () => {
    for (const env of [{}, { JWT_SECRET: '' }, { JWT_SECRET: 'x'.repeat(MIN_JWT_SECRET_LENGTH - 1) }]) {
      assert.throws(() => loadConfig(env), (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.match(error.message, /JWT_SECRET/);
        return true;
      });
    }
  });

  it('never includes the offending value in the error message', () => {
    const weak = 'super-secret-but-too-short';
    assert.ok(weak.length < MIN_JWT_SECRET_LENGTH);

    assert.throws(() => loadConfig({ JWT_SECRET: weak }), (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.ok(!error.message.includes(weak));
      return true;
    });
  });

  it('rejects out-of-range or non-numeric token lifetimes', () => {
    for (const value of ['abc', '10', '0', '-5', '999999999', '1.5']) {
      assert.throws(() => loadConfig({ JWT_SECRET: SECRET, JWT_EXPIRES_IN_SECONDS: value }), ConfigError, value);
    }
  });
});

describe('loadConfig: rate limits', () => {
  it('uses the documented defaults: login 10 per 15 minutes, registration 5 per hour', () => {
    const { rateLimit } = loadConfig({ JWT_SECRET: SECRET });

    assert.deepEqual(rateLimit, {
      login: { windowMs: 15 * 60 * 1000, max: 10 },
      register: { windowMs: 60 * 60 * 1000, max: 5 },
    });
    assert.deepEqual(rateLimit, DEFAULT_RATE_LIMITS, 'the exported defaults are the ones in effect');
  });

  it('reads overrides for each limit independently (window in seconds, converted to milliseconds)', () => {
    const { rateLimit } = loadConfig({
      JWT_SECRET: SECRET,
      RATE_LIMIT_LOGIN_MAX: '20',
      RATE_LIMIT_LOGIN_WINDOW_SECONDS: '300',
      RATE_LIMIT_REGISTER_MAX: '2',
      RATE_LIMIT_REGISTER_WINDOW_SECONDS: '7200',
    });

    assert.deepEqual(rateLimit, {
      login: { windowMs: 300_000, max: 20 },
      register: { windowMs: 7_200_000, max: 2 },
    });

    const onlyLogin = loadConfig({ JWT_SECRET: SECRET, RATE_LIMIT_LOGIN_MAX: '3' }).rateLimit;
    assert.equal(onlyLogin.login.max, 3);
    assert.deepEqual(onlyLogin.register, DEFAULT_RATE_LIMITS.register, 'untouched settings keep their defaults');
  });

  const maxVariables = ['RATE_LIMIT_LOGIN_MAX', 'RATE_LIMIT_REGISTER_MAX'];
  const windowVariables = ['RATE_LIMIT_LOGIN_WINDOW_SECONDS', 'RATE_LIMIT_REGISTER_WINDOW_SECONDS'];

  it('fails closed on a limit that is not a whole number from 1 to 1000', () => {
    for (const name of maxVariables) {
      for (const value of ['0', '-1', '1001', '1.5', 'abc', '']) {
        assert.throws(
          () => loadConfig({ JWT_SECRET: SECRET, [name]: value }),
          (error: unknown) => {
            assert.ok(error instanceof ConfigError, `${name}=${JSON.stringify(value)} must be rejected`);
            assert.match(error.message, new RegExp(name));
            return true;
          },
        );
      }
    }
  });

  it('fails closed on a window that is not a whole number of seconds from 1 to 86400', () => {
    for (const name of windowVariables) {
      for (const value of ['0', '-60', '86401', '1.5', 'abc', '']) {
        assert.throws(
          () => loadConfig({ JWT_SECRET: SECRET, [name]: value }),
          (error: unknown) => {
            assert.ok(error instanceof ConfigError, `${name}=${JSON.stringify(value)} must be rejected`);
            assert.match(error.message, new RegExp(name));
            return true;
          },
        );
      }
    }
  });

  it('accepts the boundary values', () => {
    const { rateLimit } = loadConfig({
      JWT_SECRET: SECRET,
      RATE_LIMIT_LOGIN_MAX: '1',
      RATE_LIMIT_LOGIN_WINDOW_SECONDS: '1',
      RATE_LIMIT_REGISTER_MAX: '1000',
      RATE_LIMIT_REGISTER_WINDOW_SECONDS: '86400',
    });
    assert.deepEqual(rateLimit.login, { windowMs: 1000, max: 1 });
    assert.deepEqual(rateLimit.register, { windowMs: 86_400_000, max: 1000 });
  });
});
