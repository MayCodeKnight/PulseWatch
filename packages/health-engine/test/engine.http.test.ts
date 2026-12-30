import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'node:http';
import { describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createLabEngine, fakeDns, target } from './helpers/engine.js';
import { startHttpServer } from './helpers/servers.js';

describe('a successful check', () => {
  it('succeeds when the server answers with the expected status', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end('ok'));
    const before = Date.now();
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/health`, { id: 'mon-42' }));

    const { checkedAt, latencyMs, ...rest } = result;
    assert.deepEqual(rest, { monitorId: 'mon-42', statusCode: 200, success: true, errorType: null, errorMessage: null });
    assert.ok(checkedAt.getTime() >= before && checkedAt.getTime() <= Date.now());
    assert.ok(Number.isInteger(latencyMs) && latencyMs! >= 0 && latencyMs! < 4_000, `latency ${latencyMs}`);
    await server.allConnectionsClosed();
  });

  it('sends one GET with a fixed set of headers: no cookies, no credentials, nothing from the user', async (t) => {
    const seen: Array<{ method?: string; url?: string; headers: IncomingHttpHeaders }> = [];
    const server = await startHttpServer(t, (req, res) => {
      seen.push({ method: req.method, url: req.url, headers: req.headers });
      res.setHeader('Set-Cookie', 'session=abc');
      res.end();
    });
    const dns = fakeDns({ 'api.example.com': ['127.0.0.1'] });
    const engine = createLabEngine({ resolver: dns.resolver });
    const url = `http://api.example.com:${server.port}/v1/status?full=true#ignored`;
    await engine.check(target(url));
    await engine.check(target(url));

    assert.equal(seen.length, 2);
    for (const request of seen) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, '/v1/status?full=true');
      assert.deepEqual(request.headers, {
        host: `api.example.com:${server.port}`, // the name, although we connected to the address
        'user-agent': 'PulseWatch/1.0 (health check)',
        accept: '*/*',
        'accept-encoding': 'identity',
        connection: 'close',
      });
    }
    assert.equal(server.connectionCount(), 2, 'a new connection for every check');
  });
});

describe('the expected status', () => {
  it('reports an unexpected status as HTTP_STATUS, with the status that was received', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.writeHead(503).end('down'));
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`));

    assert.equal(result.success, false);
    assert.equal(result.statusCode, 503);
    assert.equal(result.errorType, 'HTTP_STATUS');
    assert.equal(result.errorMessage, 'Expected HTTP status 200 but received 503');
    assert.equal(typeof result.latencyMs, 'number');
  });

  it('is configurable per monitor: success means exactly that status', async (t) => {
    const server = await startHttpServer(t, (req, res) => res.writeHead(Number(req.url!.slice(1))).end());
    const engine = createLabEngine();
    const cases: Array<[received: number, expected: number]> = [
      [204, 204], [201, 200], [200, 201], [404, 404], [401, 401], [500, 500], [301, 301], [200, 204],
    ];
    for (const [received, expectedStatus] of cases) {
      const result = await engine.check(target(`http://127.0.0.1:${server.port}/${received}`, { expectedStatus }));
      assert.equal(result.statusCode, received);
      assert.equal(result.success, received === expectedStatus, `${received} against ${expectedStatus}`);
      assert.equal(result.errorType, received === expectedStatus ? null : 'HTTP_STATUS');
    }
  });
});

describe('latency', () => {
  it('includes the time the server takes to answer', async (t) => {
    const server = await startHttpServer(t, async (_req, res) => {
      await sleep(200);
      res.end();
    });
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`));
    assert.ok(result.latencyMs! >= 190 && result.latencyMs! < 2_000, `latency ${result.latencyMs}`);
  });

  it('includes the DNS lookup', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const slowDns = fakeDns({ 'slow.example.com': async () => (await sleep(200), ['127.0.0.1']) });
    const result = await createLabEngine({ resolver: slowDns.resolver }).check(target(`http://slow.example.com:${server.port}/`));
    assert.ok(result.latencyMs! >= 190, `latency ${result.latencyMs}`);
  });

  it('is measured on the monotonic clock up to the response headers, and rounded', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const readings = [1_000, 1_234.6];
    const clock = { now: () => new Date('2030-01-01T12:00:00.000Z'), monotonic: () => readings.shift() ?? 999_999 };
    const result = await createLabEngine({ clock }).check(target(`http://127.0.0.1:${server.port}/`));

    assert.equal(result.latencyMs, 235);
    assert.equal(result.checkedAt.toISOString(), '2030-01-01T12:00:00.000Z', 'the timestamp comes from the wall clock');
  });
});
