import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_ARGON2_OPTIONS, createPasswordHasher } from '../src/modules/auth/password.js';
import { PASSWORD, TEST_ARGON2 } from './helpers.js';

describe('password hasher (Argon2id)', () => {
  it('uses Argon2id with the documented production parameters by default', async () => {
    assert.deepEqual(DEFAULT_ARGON2_OPTIONS, { memoryCost: 65536, timeCost: 3, parallelism: 4 });

    const hash = await createPasswordHasher().hash(PASSWORD);

    // PHC format: $argon2id$v=19$m=<KiB>,t=<passes>,p=<lanes>$<salt>$<hash>
    assert.match(hash, /^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/);
    assert.ok(!hash.includes(PASSWORD));
  });

  it('verifies the right password and rejects wrong ones', async () => {
    const hasher = createPasswordHasher(TEST_ARGON2);
    const hash = await hasher.hash(PASSWORD);

    assert.equal(await hasher.verify(hash, PASSWORD), true);
    assert.equal(await hasher.verify(hash, `${PASSWORD} `), false); // whitespace matters
    assert.equal(await hasher.verify(hash, PASSWORD.toUpperCase()), false);
    assert.equal(await hasher.verify(hash, ''), false);
  });

  it('salts every hash: the same password never produces the same hash twice', async () => {
    const hasher = createPasswordHasher(TEST_ARGON2);
    const [a, b] = await Promise.all([hasher.hash(PASSWORD), hasher.hash(PASSWORD)]);

    assert.notEqual(a, b);
    assert.equal(await hasher.verify(a, PASSWORD), true);
    assert.equal(await hasher.verify(b, PASSWORD), true);
  });

  it('reads cost parameters from the stored hash, so old hashes keep verifying after a settings change', async () => {
    const oldHash = await createPasswordHasher({ memoryCost: 1024, timeCost: 1, parallelism: 1 }).hash(PASSWORD);
    const newer = createPasswordHasher({ memoryCost: 2048, timeCost: 2, parallelism: 1 });

    assert.equal(await newer.verify(oldHash, PASSWORD), true);
  });

  it('verifyDummy performs a verification without needing a real account', async () => {
    const hasher = createPasswordHasher(TEST_ARGON2);
    await assert.doesNotReject(hasher.verifyDummy(PASSWORD));
    await assert.doesNotReject(hasher.verifyDummy('anything else'));
  });
});
