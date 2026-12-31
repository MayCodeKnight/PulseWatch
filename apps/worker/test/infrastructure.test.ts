import assert from 'node:assert/strict';
import net, { type AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { createInfrastructure } from '../src/infrastructure.js';

/** A local port with nothing listening on it. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

describe('worker infrastructure', () => {
  it('refuses to start without usable settings, without repeating them', () => {
    assert.throws(() => createInfrastructure({}), /DATABASE_URL is not configured/);
    assert.throws(
      () => createInfrastructure({ REDIS_URL: 'http://user:hunter2@localhost' }),
      (error: Error) => /REDIS_URL/.test(error.message) && !error.message.includes('hunter2'),
    );
  });

  it('names every unreachable service, leaks no credentials and still closes', { timeout: 20_000 }, async () => {
    const port = await closedPort();
    const lines: string[] = [];
    const infrastructure = createInfrastructure(
      {
        DATABASE_URL: `postgresql://someone:hunter2@127.0.0.1:${port}/pulsewatch`,
        REDIS_URL: `redis://:hunter2@127.0.0.1:${port}`,
      },
      (line) => lines.push(line),
    );

    try {
      await assert.rejects(infrastructure.verify(3000), (error: Error) => {
        assert.match(
          error.message,
          /PostgreSQL did not answer \(DatabaseNotReachable\); Redis did not answer PING \(ECONNREFUSED\)/,
        );
        assert.doesNotMatch(error.message, /hunter2/);
        return true;
      });
    } finally {
      await infrastructure.close();
    }
    assert.doesNotMatch(lines.join('\n'), /hunter2/);
  });
});
