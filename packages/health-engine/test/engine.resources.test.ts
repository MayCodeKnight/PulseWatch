import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createLabEngine, fakeDns, target } from './helpers/engine.js';
import { closedPort, startHttpServer, startTcpServer } from './helpers/servers.js';

/** Handles that keep a Node process busy: a leak shows up as a number that does not go back down. */
const openHandles = () =>
  process.getActiveResourcesInfo().filter((name) => name === 'Timeout' || name === 'TCPSocketWrap').sort();

describe('response bodies', () => {
  it('stops receiving an oversized body and closes the connection', async (t) => {
    const chunk = Buffer.alloc(64 * 1024, 'x');
    const total = 128 * 1024 * 1024;
    let written = 0;
    let finishedSending!: (completely: boolean) => void;
    const outcome = new Promise<boolean>((resolve) => (finishedSending = resolve));
    const server = await startHttpServer(t, (_req, res) => {
      res.writeHead(200, { 'Content-Length': total });
      res.on('close', () => finishedSending(res.writableFinished));
      const pump = () => {
        while (written < total) {
          written += chunk.length;
          if (!res.write(chunk)) return void res.once('drain', pump);
        }
        res.end();
      };
      pump();
    });

    const result = await createLabEngine({ maxBodyBytes: 64 * 1024 }).check(target(`http://127.0.0.1:${server.port}/`));

    assert.equal(result.success, true, 'the status was 200; the size of the body is not a health signal');
    assert.equal(await outcome, false, 'the server could not send everything');
    assert.ok(written < total / 2, `server managed to push ${written} bytes`);
    await server.allConnectionsClosed();
  });

  it('does not wait for a body that never ends, and does not count it as latency', async (t) => {
    const server = await startHttpServer(t, (_req, res) => {
      res.writeHead(200);
      const stream = setInterval(() => res.write('event\n'), 50);
      res.on('close', () => clearInterval(stream));
    });

    const startedAt = performance.now();
    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`, { timeoutMs: 20_000 }));
    const took = performance.now() - startedAt;

    assert.equal(result.success, true);
    assert.ok(took >= 900 && took < 4_000, `gave up on the body after about a second, took ${took}`);
    assert.ok(result.latencyMs! < 800, `latency stops at the headers, was ${result.latencyMs}`);
    await server.allConnectionsClosed();
  });

  it('keeps the verdict when the time budget runs out, or the server hangs up, during the body', async (t) => {
    const server = await startHttpServer(t, (req, res) => {
      res.writeHead(200, { 'Content-Length': 1_000 });
      res.write('partial');
      if (req.url === '/hang-up') setTimeout(() => res.destroy(), 30);
    });
    const engine = createLabEngine();
    const base = `http://127.0.0.1:${server.port}`;

    for (const result of [await engine.check(target(`${base}/stall`, { timeoutMs: 300 })), await engine.check(target(`${base}/hang-up`))]) {
      assert.deepEqual([result.success, result.statusCode, result.errorType], [true, 200, null]);
    }
    await server.allConnectionsClosed();
  });
});

describe('cleanup', () => {
  it('leaves no socket or timer behind after success, failure or timeout', async (t) => {
    const ok = await startHttpServer(t, (_req, res) => res.end('ok'));
    const silent = await startTcpServer(t, (socket) => socket.resume());
    const refused = await closedPort();
    const engine = createLabEngine();
    await nextTurn();
    const before = openHandles();

    // A long timeout on purpose: if the deadline timer were not cleared, it would still be there.
    const results = [
      await engine.check(target(`http://127.0.0.1:${ok.port}/`, { timeoutMs: 60_000 })),
      await engine.check(target(`http://127.0.0.1:${refused}/`, { timeoutMs: 60_000 })),
      await engine.check(target('http://10.0.0.1/', { timeoutMs: 60_000 })),
      await engine.check(target(`http://127.0.0.1:${silent.port}/`, { timeoutMs: 200 })),
    ];
    assert.deepEqual(results.map((r) => r.errorType), [null, 'CONNECTION_REFUSED', 'BLOCKED_DESTINATION', 'TIMEOUT']);

    await ok.allConnectionsClosed();
    await silent.allConnectionsClosed();
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(openHandles(), before);
  });
});

describe('concurrency', () => {
  it('runs many checks at once without mixing them up', async (t) => {
    const server = await startHttpServer(t, (req, res) => {
      const status = Number(req.url!.slice(1));
      setTimeout(() => res.writeHead(status).end(), status === 201 ? 150 : 20);
    });
    const silent = await startTcpServer(t, (socket) => socket.resume());
    const refused = await closedPort();
    const engine = createLabEngine({ resolver: fakeDns({ 'many.example.com': ['127.0.0.1'] }).resolver });

    const cases = [
      { url: `http://many.example.com:${server.port}/200`, statusCode: 200, errorType: null },
      { url: `http://127.0.0.1:${server.port}/201`, statusCode: 201, errorType: 'HTTP_STATUS' },
      { url: `http://127.0.0.1:${server.port}/503`, statusCode: 503, errorType: 'HTTP_STATUS' },
      { url: `http://127.0.0.1:${silent.port}/`, statusCode: null, errorType: 'TIMEOUT' },
      { url: `http://127.0.0.1:${refused}/`, statusCode: null, errorType: 'CONNECTION_REFUSED' },
      { url: 'http://192.168.1.1/', statusCode: null, errorType: 'BLOCKED_DESTINATION' },
      { url: 'http://unknown.example.com/', statusCode: null, errorType: 'DNS_FAILURE' },
    ];
    const jobs = Array.from({ length: 140 }, (_, i) => ({ id: `monitor-${i}`, ...cases[i % cases.length]! }));

    const startedAt = performance.now();
    const results = await Promise.all(
      jobs.map((job) => engine.check(target(job.url, { id: job.id, timeoutMs: job.errorType === 'TIMEOUT' ? 1_000 : 15_000 }))),
    );

    results.forEach((result, i) => {
      const job = jobs[i]!;
      assert.deepEqual([result.monitorId, result.statusCode, result.errorType], [job.id, job.statusCode, job.errorType], job.url);
    });
    // 20 timeouts of 1 s plus 40 slow or delayed answers, one after another, would take far longer.
    assert.ok(performance.now() - startedAt < 12_000, 'the checks ran in parallel');
    await server.allConnectionsClosed(3_000);
    await silent.allConnectionsClosed(3_000);
  });
});
