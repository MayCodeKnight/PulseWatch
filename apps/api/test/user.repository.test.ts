import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { createPrismaUserStore } from '../src/modules/auth/user.repository.js';
import { DuplicateEmailError } from '../src/modules/auth/user.store.js';

/** A stand-in for the Prisma client that records the arguments it receives. */
function fakeDb(behaviour: { create?: () => Promise<unknown>; findUnique?: () => Promise<unknown> } = {}) {
  const calls: Array<{ method: string; args: { select?: Record<string, boolean>; where?: unknown } }> = [];
  const row = { id: 'u1', name: 'Alice', email: 'alice@example.com', createdAt: new Date(0) };
  const db = {
    user: {
      create: async (args: never) => (calls.push({ method: 'create', args }), (await behaviour.create?.()) ?? row),
      findUnique: async (args: never) => (calls.push({ method: 'findUnique', args }), (await behaviour.findUnique?.()) ?? row),
    },
  } as unknown as Pick<PrismaClient, 'user'>;
  return { db, calls };
}

const newUser = { name: 'Alice', email: 'alice@example.com', passwordHash: '$argon2id$stub' };

describe('Prisma user repository', () => {
  it('translates Prisma unique-constraint errors (P2002) into DuplicateEmailError', async () => {
    const { db } = fakeDb({
      create: async () => {
        throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed on the fields: (`email`)', {
          code: 'P2002',
          clientVersion: 'test',
        });
      },
    });

    await assert.rejects(createPrismaUserStore(db).create(newUser), DuplicateEmailError);
  });

  it('lets every other database error through unchanged (the error handler makes it a generic 500)', async () => {
    const other = new Prisma.PrismaClientKnownRequestError('Record not found', { code: 'P2025', clientVersion: 'test' });
    const plain = new Error('connection reset');

    for (const failure of [other, plain]) {
      const { db } = fakeDb({
        create: async () => {
          throw failure;
        },
      });
      await assert.rejects(createPrismaUserStore(db).create(newUser), (error) => error === failure);
    }
  });

  it('never selects passwordHash when creating or reading profiles', async () => {
    const { db, calls } = fakeDb();
    const store = createPrismaUserStore(db);

    await store.create(newUser);
    await store.findById('u1');

    assert.equal(calls.length, 2);
    for (const { args } of calls) {
      assert.ok(args.select, 'an explicit select is required so new columns are not exposed by accident');
      assert.equal(args.select.passwordHash, undefined);
      assert.deepEqual(Object.keys(args.select).sort(), ['createdAt', 'email', 'id', 'name']);
    }
  });

  it('selects passwordHash only when looking a user up by email for login', async () => {
    const { db, calls } = fakeDb();
    await createPrismaUserStore(db).findByEmail('alice@example.com');

    assert.equal(calls[0]!.args.select!.passwordHash, true);
    assert.deepEqual(calls[0]!.args.where, { email: 'alice@example.com' });
  });
});
