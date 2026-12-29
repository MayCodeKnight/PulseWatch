import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { decodeJwt } from 'jose';
import { TokenVerificationError, createTokenService } from '../src/modules/auth/jwt.js';
import { createTestConfig } from './helpers.js';

describe('JWT token service', () => {
  it('signs a token that verifies back to the same user id', async () => {
    const tokens = createTokenService(createTestConfig().jwt);
    const { token, expiresIn } = await tokens.sign('user-123');

    assert.equal(expiresIn, 3600);
    assert.deepEqual(await tokens.verify(token), { userId: 'user-123' });
  });

  it('honours the configured lifetime', async () => {
    const tokens = createTokenService(createTestConfig({ expiresInSeconds: 120 }).jwt);
    const { token, expiresIn } = await tokens.sign('user-123');
    const claims = decodeJwt(token);

    assert.equal(expiresIn, 120);
    assert.equal(claims.exp! - claims.iat!, 120);
    // `exp` must be "now + lifetime" (an absolute time), not just the lifetime.
    assert.ok(Math.abs(claims.exp! - (Math.floor(Date.now() / 1000) + 120)) <= 2);
  });

  it('rejects a token signed with another secret as "invalid"', async () => {
    const mine = createTokenService(createTestConfig().jwt);
    const theirs = createTokenService(createTestConfig().jwt); // different random secret
    const { token } = await theirs.sign('user-123');

    await assert.rejects(mine.verify(token), (error: unknown) => {
      assert.ok(error instanceof TokenVerificationError);
      assert.equal(error.reason, 'invalid');
      return true;
    });
  });

  it('reports an expired token as "expired", not just "invalid"', async () => {
    // Back-date the clock so the token is already past its expiry when verified.
    const realNow = Date.now;
    const config = createTestConfig({ expiresInSeconds: 60 });
    const tokens = createTokenService(config.jwt);
    Date.now = () => realNow() - 2 * 60 * 1000;
    let token: string;
    try {
      ({ token } = await tokens.sign('user-123'));
    } finally {
      Date.now = realNow;
    }

    await assert.rejects(tokens.verify(token), (error: unknown) => {
      assert.ok(error instanceof TokenVerificationError);
      assert.equal(error.reason, 'expired');
      return true;
    });
  });

  it('rejects tokens minted for a different issuer or audience', async () => {
    const config = createTestConfig();
    const other = createTokenService({ ...config.jwt, issuer: 'other-issuer' });
    const another = createTokenService({ ...config.jwt, audience: 'other-audience' });
    const mine = createTokenService(config.jwt);

    for (const foreign of [other, another]) {
      const { token } = await foreign.sign('user-123');
      await assert.rejects(mine.verify(token), TokenVerificationError);
    }
  });

  it('rejects non-token input without throwing anything else', async () => {
    const tokens = createTokenService(createTestConfig().jwt);
    for (const junk of ['', 'abc', 'a.b', 'a.b.c', '....', 'ey.ey.ey']) {
      await assert.rejects(tokens.verify(junk), TokenVerificationError, JSON.stringify(junk));
    }
  });
});
