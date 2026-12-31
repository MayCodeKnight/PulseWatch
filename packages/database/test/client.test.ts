import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { createPrismaClient } from '../src/client.js';

describe('database client', () => {
  /**
   * Regression test for a silent data bug: with a session time zone other than UTC, the Prisma
   * adapter stores every timestamp shifted by the server's offset (see src/client.ts).
   *
   * No database is needed: a stand-in server reads the first message the real client sends, which
   * carries the session settings, and hangs up.
   */
  it('asks PostgreSQL for a UTC session', async (t) => {
    const startup: Record<string, string> = {};
    const server = net.createServer((socket) => {
      socket.once('data', (message) => {
        // StartupMessage: int32 length, int32 protocol version, then "key\0value\0" pairs and a final \0.
        const fields = Buffer.from(message).subarray(8, -2).toString().split('\0');
        for (let i = 0; i + 1 < fields.length; i += 2) startup[fields[i]!] = fields[i + 1]!;
        socket.destroy();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const prisma = createPrismaClient(
      `postgresql://someone:secret@127.0.0.1:${(server.address() as AddressInfo).port}/pulsewatch`,
    );
    await assert.rejects(prisma.$queryRaw`SELECT 1`);
    await prisma.$disconnect();

    assert.equal(startup.user, 'someone', 'the stand-in server received the startup message');
    assert.match(startup.options ?? '', /(^| )-c TimeZone=UTC( |$)/);
  });

  it('refuses to start without a database URL', () => {
    assert.throws(() => createPrismaClient(undefined), /DATABASE_URL is not configured/);
    assert.throws(() => createPrismaClient(''), /DATABASE_URL is not configured/);
  });

  it('refuses a URL that would replace the UTC setting, without repeating the URL', () => {
    const url = 'postgresql://someone:hunter2@localhost:5432/db?schema=public&options=-c%20statement_timeout%3D5';
    assert.throws(
      () => createPrismaClient(url),
      (error: Error) => /must not set "options"/.test(error.message) && !error.message.includes('hunter2'),
    );
  });
});
