import { randomBytes } from 'node:crypto';
import { argon2id, hash, verify } from 'argon2';

/**
 * Password hashing with Argon2id.
 *
 * Argon2id is the current recommendation for password storage: it is memory-hard
 * (so GPUs/ASICs gain little) and mixes the data-dependent and data-independent
 * passes of Argon2 to resist both brute force and side-channel attacks.
 *
 * The parameters below are spelled out explicitly (they equal the `argon2`
 * package defaults and the "second recommended option" of RFC 9106) so a library
 * upgrade can never silently weaken them.
 */
export interface Argon2Options {
  /** Memory used per hash, in KiB. */
  memoryCost: number;
  /** Number of passes over the memory. */
  timeCost: number;
  /** Number of parallel lanes. */
  parallelism: number;
}

export const DEFAULT_ARGON2_OPTIONS: Readonly<Argon2Options> = {
  memoryCost: 64 * 1024, // 64 MiB
  timeCost: 3,
  parallelism: 4,
};

export interface PasswordHasher {
  /** Returns a self-describing PHC string: `$argon2id$v=19$m=...,t=...,p=...$<salt>$<hash>`. */
  hash(plain: string): Promise<string>;
  /** Constant-time comparison. Parameters and salt are read from the stored hash. */
  verify(storedHash: string, plain: string): Promise<boolean>;
  /**
   * Performs the same amount of Argon2 work as `verify` against a throw-away hash.
   * Used when a login names an unknown email, so "no such user" and "wrong
   * password" take about the same time and cannot be told apart by timing.
   */
  verifyDummy(plain: string): Promise<void>;
}

export function createPasswordHasher(options: Argon2Options = DEFAULT_ARGON2_OPTIONS): PasswordHasher {
  const hashOptions = { ...options, type: argon2id } as const;

  // Computed once, eagerly, so even the very first unknown-email login is not slower.
  const dummyHash = hash(randomBytes(32).toString('hex'), hashOptions);
  // Avoid an "unhandled rejection" warning if it fails before first use; the failure
  // is still surfaced when verifyDummy awaits it.
  dummyHash.catch(() => undefined);

  return {
    // The library generates a fresh random 16-byte salt for every call.
    hash: (plain) => hash(plain, hashOptions),
    verify: (storedHash, plain) => verify(storedHash, plain),
    async verifyDummy(plain) {
      await verify(await dummyHash, plain);
    },
  };
}
