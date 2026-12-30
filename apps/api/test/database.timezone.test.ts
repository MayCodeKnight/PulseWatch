import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';

/**
 * Regression test for a silent data bug: with a session time zone other than UTC, the Prisma
 * adapter stores every timestamp shifted by the server's offset (see src/lib/prisma.ts).
 *
 * No database is needed: a stand-in server reads the first message the real client sends, which
 * carries the session settings, and hangs up.
 */
describe('database connection', () => {
  it('asks PostgreSQL for a UTC session', async (t) => {
    let startup: Record<string, string> = {};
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

    // Set before the module is loaded; dotenv never overrides a variable that already exists.
    process.env.DATABASE_URL = `postgresql://someone:secret@127.0.0.1:${(server.address() as AddressInfo).port}/pulsewatch`;
    const { prisma } = await import('../src/lib/prisma.js');
    await assert.rejects(prisma.$queryRaw`SELECT 1`);
    await prisma.$disconnect();

    assert.equal(startup.user, 'someone', 'the stand-in server received the startup message');
    assert.match(startup.options ?? '', /(^| )-c TimeZone=UTC( |$)/);
  });
});
