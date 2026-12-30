import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHealthCheckEngine, MAX_TIMEOUT_MS, type HealthCheckResult } from '../src/index.js';
import { createLabEngine, dnsError, fakeDns, loopbackAllowed, target } from './helpers/engine.js';
import { closedPort, startHttpServer, startTcpServer } from './helpers/servers.js';

/** Every failure has this shape; no message may leak an address, a port or raw error text. */
function assertFailure(result: HealthCheckResult, errorType: string, message: RegExp) {
  assert.equal(result.success, false);
  assert.equal(result.errorType, errorType, result.errorMessage ?? '');
  assert.equal(result.statusCode, null);
  assert.match(result.errorMessage!, message);
  assert.doesNotMatch(result.errorMessage!, /127\.0\.0\.|internal-name|\bE[A-Z]{4,}\b|\n| at /);
}

const neverAnswers = () => new Promise<string[]>(() => {});

describe('DNS failures', () => {
  const run = (answer: () => Promise<string[]>) =>
    createLabEngine({ resolver: fakeDns({ 'site.example.com': answer }).resolver }).check(target('http://site.example.com/'));

  it('reports a name that does not exist', async () => {
    for (const code of ['ENOTFOUND', 'ENODATA']) {
      const result = await run(async () => Promise.reject(dnsError(code)));
      assertFailure(result, 'DNS_FAILURE', /does not exist or has no address/);
      assert.equal(typeof result.latencyMs, 'number');
    }
    assertFailure(await run(async () => []), 'DNS_FAILURE', /does not exist or has no address/);
  });

  it('reports a DNS server that fails, also when the error looks like a connection error', async () => {
    for (const code of ['ESERVFAIL', 'ETIMEOUT', 'ECONNREFUSED', 'EREFUSED']) {
      assertFailure(await run(async () => Promise.reject(dnsError(code))), 'DNS_FAILURE', /no usable answer/);
    }
  });
});

describe('connection failures', () => {
  it('connection refused', async () => {
    const result = await createLabEngine().check(target(`http://127.0.0.1:${await closedPort()}/`, { timeoutMs: 10_000 }));
    assertFailure(result, 'CONNECTION_REFUSED', /refused/);
    assert.equal(typeof result.latencyMs, 'number');
  });

  it('connection reset', async (t) => {
    const server = await startTcpServer(t, (socket) => socket.once('data', () => socket.resetAndDestroy()));
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`));
    assertFailure(result, 'CONNECTION_RESET', /closed the connection/);
  });

  it('connection closed politely but without any response', async (t) => {
    const server = await startTcpServer(t, (socket) => socket.once('data', () => socket.end()));
    assertFailure(await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`)), 'CONNECTION_RESET', /closed/);
  });

  it('tries the next address when one of several does not work', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end()); // listens on 127.0.0.1 only
    const dns = fakeDns({ 'two.example.com': ['127.0.0.2', '127.0.0.1'] });
    const result = await createLabEngine({ resolver: dns.resolver }).check(target(`http://two.example.com:${server.port}/`));
    assert.equal(result.success, true, result.errorMessage ?? '');
  });

  it('reports one clear reason when every address fails', async () => {
    const dns = fakeDns({ 'two.example.com': ['127.0.0.2', '127.0.0.1'] });
    const url = `http://two.example.com:${await closedPort()}/`;
    const result = await createLabEngine({ resolver: dns.resolver }).check(target(url, { timeoutMs: 15_000 }));
    assertFailure(result, 'CONNECTION_REFUSED', /refused/);
  });
});

describe('answers that are not a usable HTTP response', () => {
  const answer = async (t: Parameters<typeof startTcpServer>[0], bytes: string) => {
    const server = await startTcpServer(t, (socket) => socket.once('data', () => socket.write(bytes)));
    return createLabEngine().check(target(`http://127.0.0.1:${server.port}/`));
  };

  it('something that is not HTTP', async (t) => {
    assertFailure(await answer(t, '220 mail.example.com ESMTP ready\r\n'), 'INVALID_RESPONSE', /valid HTTP/);
  });

  it('a flood of headers', async (t) => {
    const flood = `HTTP/1.1 200 OK\r\n${`X-Padding: ${'a'.repeat(1_000)}\r\n`.repeat(40)}\r\n`;
    assertFailure(await answer(t, flood), 'INVALID_RESPONSE', /valid HTTP/);
  });

  it('a protocol switch nobody asked for does not leave the check hanging', async (t) => {
    const result = await answer(t, 'HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n');
    assertFailure(result, 'CONNECTION_RESET', /closed/);
  });
});

describe('timeouts: one budget for the whole check', () => {
  it('server accepts but never answers', async (t) => {
    // It has to read, or it would never notice that the engine hung up.
    const server = await startTcpServer(t, (socket) => socket.resume());
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`, { timeoutMs: 300 }));

    assertFailure(result, 'TIMEOUT', /within 300 ms \(while waiting for the response\)/);
    assert.ok(result.latencyMs! >= 280 && result.latencyMs! < 2_000, `latency ${result.latencyMs}`);
    await server.allConnectionsClosed();
  });

  it('a server that keeps sending a little, so that no socket is ever idle', async (t) => {
    const server = await startTcpServer(t, (socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 200 OK\r\nX-Slow: ');
        const drip = setInterval(() => socket.write('a'), 50);
        socket.once('close', () => clearInterval(drip));
      });
    });
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`, { timeoutMs: 400 }));
    assertFailure(result, 'TIMEOUT', /within 400 ms/);
    await server.allConnectionsClosed();
  });

  it('includes DNS resolution', async () => {
    const dns = fakeDns({ 'stuck.example.com': neverAnswers });
    const result = await createLabEngine({ resolver: dns.resolver }).check(target('http://stuck.example.com/', { timeoutMs: 200 }));
    assertFailure(result, 'TIMEOUT', /within 200 ms \(while resolving the host name\)/);
    assert.ok(result.latencyMs! >= 180 && result.latencyMs! < 2_000);
  });

  it(`is never longer than ${MAX_TIMEOUT_MS} ms, whatever the monitor says`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const engine = createLabEngine({ resolver: fakeDns({ 'stuck.example.com': neverAnswers }).resolver });
    const pending = engine.check(target('http://stuck.example.com/', { timeoutMs: 999_999_999 }));
    t.mock.timers.tick(MAX_TIMEOUT_MS);
    assertFailure(await pending, 'TIMEOUT', new RegExp(`within ${MAX_TIMEOUT_MS} ms`));
  });
});

describe('invalid input', () => {
  it('an invalid URL is reported without any network activity', async () => {
    const dns = fakeDns({});
    const engine = createHealthCheckEngine({ resolver: dns.resolver });
    for (const url of ['not a url', 'ftp://example.com/', 'http://user:secret@example.com/']) {
      const result = await engine.check(target(url));
      assertFailure(result, 'INVALID_URL', /URL/);
      assert.equal(result.latencyMs, null);
      assert.doesNotMatch(result.errorMessage!, /secret/);
    }
    assert.deepEqual(dns.calls, []);
  });

  it('unusable monitor settings are reported, not acted on', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const url = `http://127.0.0.1:${server.port}/`;
    const bad = [
      { timeoutMs: 0 }, { timeoutMs: -1 }, { timeoutMs: 1.5 }, { timeoutMs: Number.NaN }, { timeoutMs: Infinity },
      { expectedStatus: 99 }, { expectedStatus: 600 }, { expectedStatus: 200.5 }, { expectedStatus: Number.NaN },
    ];
    for (const settings of bad) {
      const result = await createLabEngine().check(target(url, settings));
      assertFailure(result, 'INVALID_CONFIG', /timeout|expected status/);
      assert.equal(result.latencyMs, null);
    }
    assert.equal(server.connectionCount(), 0);
  });
});

describe('unexpected internal errors', () => {
  const engineWithBug = (onInternalError: (error: unknown, monitorId: string) => void) =>
    createHealthCheckEngine({
      addressPolicy: loopbackAllowed,
      resolver: async () => {
        throw new TypeError('secret detail: password=hunter2');
      },
      onInternalError,
    });

  it('become a result with a neutral message; the details go to the logger only', async () => {
    const logged: Array<[unknown, string]> = [];
    const result = await engineWithBug((error, id) => logged.push([error, id])).check(target('http://site.example.com/'));

    assertFailure(result, 'INTERNAL_ERROR', /internal error/);
    assert.doesNotMatch(result.errorMessage!, /hunter2|TypeError/);
    assert.equal(result.latencyMs, null);
    assert.match(String(logged[0]![0]), /TypeError: secret detail/);
    assert.equal(logged[0]![1], 'monitor-1');
  });

  it('a logger that itself fails does not break the check', async () => {
    const throwing = engineWithBug(() => {
      throw new Error('logger down');
    });
    assert.equal((await throwing.check(target('http://site.example.com/'))).errorType, 'INTERNAL_ERROR');

    const rejecting = engineWithBug(async () => Promise.reject(new Error('logger down')));
    assert.equal((await rejecting.check(target('http://site.example.com/'))).errorType, 'INTERNAL_ERROR');
  });
});
