import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { MonitorMissingError, type HealthCheckResult } from '@pulsewatch/health-engine';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { createPrismaCheckStore } from '../src/modules/checks/check.repository.js';

const result: HealthCheckResult = {
  monitorId: 'm1',
  checkedAt: new Date('2030-01-01T00:00:00.000Z'),
  statusCode: null,
  latencyMs: 87,
  success: false,
  errorType: 'CONNECTION_REFUSED',
  errorMessage: 'The server refused the connection',
};

function fakeDb(failWith?: unknown) {
  const calls: unknown[] = [];
  const db = {
    check: {
      async create(args: unknown) {
        calls.push(args);
        if (failWith) throw failWith;
        return { id: 'c1' };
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
    await createPrismaCheckStore(db).save({ ...result, id: 'chosen-by-caller' } as HealthCheckResult);

    assert.deepEqual(calls, [{ data: result, select: { id: true } }]);
  });

  it('reports a monitor that no longer exists as such', async () => {
    const { db } = fakeDb(prismaError('P2003'));
    await assert.rejects(createPrismaCheckStore(db).save(result), MonitorMissingError);
  });

  it('passes every other database error on unchanged', async () => {
    for (const error of [prismaError('P2002'), new Error('connection refused')]) {
      const { db } = fakeDb(error);
      await assert.rejects(createPrismaCheckStore(db).save(result), (thrown) => thrown === error);
    }
  });
});
