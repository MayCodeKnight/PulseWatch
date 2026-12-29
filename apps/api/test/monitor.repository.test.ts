import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { AppError } from '../src/lib/errors.js';
import { decodeCursor, encodeCursor } from '../src/modules/monitors/monitor.cursor.js';
import { createPrismaMonitorStore } from '../src/modules/monitors/monitor.repository.js';
import { OwnerNotFoundError } from '../src/modules/monitors/monitor.store.js';

type Args = { where?: Record<string, unknown>; data?: Record<string, unknown>; select?: Record<string, boolean>; orderBy?: unknown; take?: number };

const row = {
  id: 'm1',
  name: 'Site',
  url: 'https://example.com',
  intervalSeconds: 300,
  timeoutMs: 10_000,
  expectedStatus: 200,
  isActive: true,
  createdAt: new Date(0),
  updatedAt: new Date(0),
};

const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError('boom', { code, clientVersion: 'test' });

/** A stand-in for the Prisma client that records the arguments it receives. */
function fakeDb(failWith?: unknown) {
  const calls: Array<{ method: string; args: Args }> = [];
  const run = (method: string, result: unknown) => async (args: Args) => {
    calls.push({ method, args });
    if (failWith) throw failWith;
    return result;
  };
  const db = {
    monitor: {
      create: run('create', row),
      findMany: run('findMany', [row]),
      findFirst: run('findFirst', row),
      update: run('update', row),
      delete: run('delete', row),
    },
  } as unknown as Pick<PrismaClient, 'monitor'>;
  return { db, calls };
}

describe('Prisma monitor repository: ownership is part of every query', () => {
  it('filters findById by id AND owner', async () => {
    const { db, calls } = fakeDb();
    await createPrismaMonitorStore(db).findById('owner-1', 'm1');
    assert.equal(calls[0]!.method, 'findFirst');
    assert.deepEqual(calls[0]!.args.where, { id: 'm1', userId: 'owner-1' });
  });

  it('updates and deletes with a where clause of id AND owner (one atomic statement)', async () => {
    const { db, calls } = fakeDb();
    const store = createPrismaMonitorStore(db);
    await store.update('owner-1', 'm1', { name: 'New' });
    await store.remove('owner-1', 'm1');

    assert.deepEqual(calls.map((c) => c.method), ['update', 'delete'], 'no extra lookup before or after');
    for (const call of calls) assert.deepEqual(call.args.where, { id: 'm1', userId: 'owner-1' });
  });

  it('lists only the owner\'s rows, in a total order, one page at a time', async () => {
    const { db, calls } = fakeDb();
    await createPrismaMonitorStore(db).list('owner-1', { limit: 21 });

    const { where, orderBy, take } = calls[0]!.args;
    assert.deepEqual(where, { userId: 'owner-1' });
    assert.deepEqual(orderBy, [{ createdAt: 'desc' }, { id: 'desc' }], 'createdAt then id: no two rows tie');
    assert.equal(take, 21);
  });

  it('continues after a cursor with a keyset condition, still restricted to the owner', async () => {
    const { db, calls } = fakeDb();
    const after = { createdAt: new Date('2026-01-01T00:00:00.000Z'), id: 'm9' };
    await createPrismaMonitorStore(db).list('owner-1', { limit: 5, after });

    assert.deepEqual(calls[0]!.args.where, {
      userId: 'owner-1',
      OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: 'm9' } }],
    });
  });

  it('creates with the owner from the argument, and writes only allow-listed fields', async () => {
    const { db, calls } = fakeDb();
    // A buggy caller passing extra keys must not be able to write them.
    const hostile = { name: 'A', url: 'https://example.com', userId: 'evil', id: 'chosen', createdAt: new Date(1), isActive: false };
    await createPrismaMonitorStore(db).create('owner-1', hostile);

    assert.deepEqual(calls[0]!.args.data, {
      userId: 'owner-1',
      name: 'A',
      url: 'https://example.com',
      intervalSeconds: undefined, // undefined = "use the column default"
      timeoutMs: undefined,
      expectedStatus: undefined,
    });
  });

  it('updates only allow-listed fields: never id, owner or timestamps', async () => {
    const { db, calls } = fakeDb();
    const hostile = { name: 'New', userId: 'evil', id: 'chosen', createdAt: new Date(1), updatedAt: new Date(1) };
    await createPrismaMonitorStore(db).update('owner-1', 'm1', hostile);

    const keys = Object.keys(calls[0]!.args.data!).sort();
    assert.deepEqual(keys, ['expectedStatus', 'intervalSeconds', 'isActive', 'name', 'timeoutMs', 'url']);
    assert.equal(calls[0]!.args.data!.name, 'New');
  });

  it('never selects userId, and always uses an explicit select', async () => {
    const { db, calls } = fakeDb();
    const store = createPrismaMonitorStore(db);
    await store.create('o', { name: 'A', url: 'https://example.com' });
    await store.list('o', { limit: 1 });
    await store.findById('o', 'm1');
    await store.update('o', 'm1', { name: 'B' });

    assert.equal(calls.length, 4);
    for (const { args } of calls) {
      assert.ok(args.select, 'explicit select required');
      assert.deepEqual(Object.keys(args.select).sort(), ['createdAt', 'expectedStatus', 'id', 'intervalSeconds', 'isActive', 'name', 'timeoutMs', 'updatedAt', 'url']);
    }
  });
});

describe('Prisma monitor repository: error translation', () => {
  it('turns "record not found" (P2025) from update and delete into null / false', async () => {
    const store = createPrismaMonitorStore(fakeDb(prismaError('P2025')).db);
    assert.equal(await store.update('o', 'm1', { name: 'x' }), null);
    assert.equal(await store.remove('o', 'm1'), false);
  });

  it('turns a foreign-key violation (P2003) on create into OwnerNotFoundError', async () => {
    const store = createPrismaMonitorStore(fakeDb(prismaError('P2003')).db);
    await assert.rejects(store.create('ghost', { name: 'A', url: 'https://example.com' }), OwnerNotFoundError);
  });

  it('lets every other database error through unchanged', async () => {
    for (const failure of [prismaError('P2002'), prismaError('P1001'), new Error('connection reset')]) {
      const store = createPrismaMonitorStore(fakeDb(failure).db);
      await assert.rejects(store.update('o', 'm1', { name: 'x' }), (e) => e === failure);
      await assert.rejects(store.remove('o', 'm1'), (e) => e === failure);
      await assert.rejects(store.create('o', { name: 'A', url: 'https://example.com' }), (e) => e === failure);
    }
  });
});

describe('pagination cursor', () => {
  it('round-trips exactly, including millisecond precision', () => {
    const position = { createdAt: new Date('2026-05-17T13:45:09.123Z'), id: 'cmabc123_-XYZ' };
    const decoded = decodeCursor(encodeCursor(position));
    assert.equal(decoded.createdAt.getTime(), position.createdAt.getTime());
    assert.equal(decoded.id, position.id);
  });

  it('is URL-safe (can be used in a query string without escaping)', () => {
    assert.match(encodeCursor({ createdAt: new Date(), id: 'abc' }), /^[A-Za-z0-9_-]+$/);
  });

  it('rejects anything that is not a cursor this API produced, with a 400 INVALID_CURSOR', () => {
    for (const bad of ['', '!!!', 'e30', Buffer.from('{"t":1,"i":"a"}').toString('base64url')]) {
      assert.throws(() => decodeCursor(bad), (e) => e instanceof AppError && e.status === 400 && e.code === 'INVALID_CURSOR', bad);
    }
  });
});
