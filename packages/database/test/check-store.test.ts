import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MonitorMissingError, type HealthCheckResult } from '@pulsewatch/health-engine';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { createPrismaCheckStore } from '../src/check-store.js';

const result: HealthCheckResult = {
  monitorId: 'm1',
  checkedAt: new Date('2030-01-01T00:00:00.000Z'),
  statusCode: null,
  latencyMs: 87,
  success: false,
  errorType: 'CONNECTION_REFUSED',
  errorMessage: 'The server refused the connection',
};

function fakeDb({ inserted = 1, failWith }: { inserted?: number; failWith?: unknown } = {}) {
  const calls: unknown[] = [];
  const db = {
    check: {
      async createMany(args: unknown) {
        calls.push(args);
        if (failWith) throw failWith;
        return { count: inserted };
      },
    },
  } as unknown as Pick<PrismaClient, 'check'>;
  return { db, calls };
}

const prismaError = (code: string) => new Prisma.PrismaClientKnownRequestError('boom', { code, clientVersion: 'test' });

describe('Prisma check store', () => {
  it('writes exactly the columns of a result, in a single insert', async () => {
    const { db, calls } = fakeDb();
    // An extra property must not reach the database.
    const outcome = await createPrismaCheckStore(db).save({ ...result, id: 'smuggled' } as HealthCheckResult);

    assert.equal(outcome, 'saved');
    assert.deepEqual(calls, [{ data: [result], skipDuplicates: true }]);
  });

  it('uses a given id as the primary key and reports a repeat as a duplicate', async () => {
    const first = fakeDb();
    assert.equal(await createPrismaCheckStore(first.db).save(result, { id: 'chk_1' }), 'saved');
    assert.deepEqual(first.calls, [{ data: [{ id: 'chk_1', ...result }], skipDuplicates: true }]);

    const again = fakeDb({ inserted: 0 });
    assert.equal(await createPrismaCheckStore(again.db).save(result, { id: 'chk_1' }), 'duplicate');
  });

  it('reports a monitor that no longer exists as such', async () => {
    const { db } = fakeDb({ failWith: prismaError('P2003') });
    await assert.rejects(createPrismaCheckStore(db).save(result), MonitorMissingError);
  });

  it('passes every other database error on unchanged', async () => {
    for (const error of [prismaError('P2024'), new Error('connection refused')]) {
      const { db } = fakeDb({ failWith: error });
      await assert.rejects(createPrismaCheckStore(db).save(result), (thrown) => thrown === error);
    }
  });
});
