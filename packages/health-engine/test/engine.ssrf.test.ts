import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, it, type TestContext } from 'node:test';
import { parseDestination } from '../src/destination.js';
import { isPinned, probe } from '../src/probe.js';
import { createHealthCheckEngine, type HealthCheckResult } from '../src/index.js';
import { createLabEngine, fakeDns, target } from './helpers/engine.js';
import { startHttpServer, startTcpServer } from './helpers/servers.js';

/** The production configuration (public addresses only), with DNS answers under test control. */
const createStrictEngine = (records: Record<string, string[]> = {}) =>
  createHealthCheckEngine({ resolver: fakeDns(records).resolver });

/** Records every outgoing connection attempt of this process. */
const watchConnects = (t: TestContext) => t.mock.method(net.Socket.prototype, 'connect');

function assertBlocked(result: HealthCheckResult, label = '') {
  assert.equal(result.errorType, 'BLOCKED_DESTINATION', `${label} ${result.errorMessage}`);
  assert.equal(result.success, false);
  assert.equal(result.statusCode, null);
  assert.equal(result.latencyMs, null);
  assert.doesNotMatch(result.errorMessage!, /\d+\.\d+|::/, 'the address is not disclosed');
}

describe('SSRF: addresses written in the URL', () => {
  const blocked = {
    'loopback IPv4': ['127.0.0.1', '127.255.255.254', '2130706433', '0x7f.1', '0177.0.0.1', '127.1'],
    'private IPv4': ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1'],
    'link-local IPv4': ['169.254.1.1'],
    'cloud metadata': ['169.254.169.254', '[fd00:ec2::254]', '100.100.100.200', '192.0.0.192', '168.63.129.16'],
    'unspecified': ['0.0.0.0', '0', '[::]'],
    'loopback IPv6': ['[::1]', '[0:0:0:0:0:0:0:1]'],
    'private IPv6': ['[fd00::1]', '[fc00::1]', '[fe80::1]', '[fec0::1]'],
    'IPv4-mapped IPv6': ['[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:10.0.0.1]', '[::ffff:a9fe:a9fe]', '[::ffff:8.8.8.8]'],
    'IPv4 inside other IPv6 forms': ['[::127.0.0.1]', '[64:ff9b::127.0.0.1]', '[2002:7f00:1::]'],
  };

  for (const [name, hosts] of Object.entries(blocked)) {
    it(`blocks ${name} without attempting a connection`, async (t) => {
      const connects = watchConnects(t);
      const engine = createStrictEngine();
      for (const host of hosts) {
        for (const scheme of ['http', 'https']) assertBlocked(await engine.check(target(`${scheme}://${host}/`)), host);
      }
      assert.equal(connects.mock.callCount(), 0);
    });
  }

  it('does not reach a server that is really listening on this machine', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end('internal admin page'));
    for (const host of ['127.0.0.1', '2130706433', '[::ffff:127.0.0.1]', 'localhost']) {
      assertBlocked(await createStrictEngine().check(target(`http://${host}:${server.port}/`)), host);
    }
    assert.equal(server.connectionCount(), 0);
  });

  it('(control) the connection spy does see the connection of an allowed check', async (t) => {
    const connects = watchConnects(t);
    const server = await startHttpServer(t, (_req, res) => res.end());
    assert.equal((await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`))).success, true);
    assert.ok(connects.mock.callCount() >= 1);
  });
});

describe('SSRF: host names that lead somewhere private', () => {
  it('blocks a harmless looking name that resolves to a private address', async (t) => {
    const connects = watchConnects(t);
    const privates = ['10.0.0.5', '192.168.1.10', '172.20.0.2', '169.254.169.254', '::1', 'fd00:0:0:0:0:0:0:5', 'fe80::1', '::ffff:10.0.0.5', '0.0.0.0'];
    for (const address of privates) {
      const engine = createStrictEngine({ 'public-looking.example.com': [address] });
      assertBlocked(await engine.check(target('https://public-looking.example.com/')), address);
    }
    assert.equal(connects.mock.callCount(), 0);
  });

  it('does not reach a listening server through a name pointing at it', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const engine = createStrictEngine({ 'sneaky.example.com': ['127.0.0.1'] });
    assertBlocked(await engine.check(target(`http://sneaky.example.com:${server.port}/`)));
    assert.equal(server.connectionCount(), 0);
  });

  it('rejects the whole answer when only ONE of the addresses is private', async (t) => {
    // 127.0.0.1 is allowed by the lab policy and has a server; it still must not be used.
    const server = await startHttpServer(t, (_req, res) => res.end());
    const answers = [
      ['127.0.0.1', '10.0.0.5'],
      ['10.0.0.5', '127.0.0.1'],
      ['127.0.0.1', 'fd00:0:0:0:0:0:0:1'],
      ['127.0.0.1', '127.0.0.1', '::ffff:127.0.0.1'],
    ];
    for (const answer of answers) {
      const engine = createLabEngine({ resolver: fakeDns({ 'mixed.example.com': answer }).resolver });
      assertBlocked(await engine.check(target(`http://mixed.example.com:${server.port}/`)), answer.join(' + '));
    }
    assert.equal(server.connectionCount(), 0);
  });

  it('rejects an answer that is not an IP address at all', async (t) => {
    const connects = watchConnects(t);
    for (const answer of ['internal-host.corp', '127.1', '2130706433', '']) {
      assertBlocked(await createStrictEngine({ 'odd.example.com': [answer] }).check(target('http://odd.example.com/')), answer);
    }
    assert.equal(connects.mock.callCount(), 0);
  });
});

describe('SSRF: DNS rebinding', () => {
  it('resolves once and connects to the address that was validated, not to a later answer', async (t) => {
    const hosts: Array<string | undefined> = [];
    const server = await startHttpServer(t, (req, res) => {
      hosts.push(req.headers.host);
      res.end();
    });
    // A hostile DNS server: harmless the first time, internal from then on.
    let lookups = 0;
    const dns = fakeDns({ 'rebind.example.com': async () => (++lookups === 1 ? ['127.0.0.1'] : ['10.0.0.5']) });
    const engine = createLabEngine({ resolver: dns.resolver });
    const url = `http://rebind.example.com:${server.port}/`;

    const first = await engine.check(target(url));
    assert.equal(first.success, true, first.errorMessage ?? '');
    assert.equal(lookups, 1, 'the name is never resolved a second time for the connection');
    assert.deepEqual(hosts, [`rebind.example.com:${server.port}`]);

    // The next check resolves again - and validates again.
    assertBlocked(await engine.check(target(url)));
    assert.equal(server.connectionCount(), 1);
  });

  it('sends nothing if the socket somehow ends up at an address that was not validated', async (t) => {
    let received = '';
    const server = await startTcpServer(t, (socket) => socket.on('data', (chunk) => (received += chunk)));
    const controller = new AbortController();
    const attempt = probe({
      destination: parseDestination(`http://127.0.0.1:${server.port}/`),
      addresses: [{ address: '127.0.0.2', family: 4 }], // "validated", but the socket goes to 127.0.0.1
      signal: controller.signal,
      timeoutMs: 2_000,
      maxBodyBytes: 1_024,
      extraCaCertificates: [],
      monotonic: () => performance.now(),
      onPhase: () => {},
    });

    await assert.rejects(attempt, { name: 'CheckFailure', type: 'BLOCKED_DESTINATION' });
    await server.allConnectionsClosed();
    assert.equal(received, '', 'not a single byte of the request left');
  });

  it('compares addresses by value, not by spelling', () => {
    const pinned = [{ address: '2606:4700:0:0:0:0:0:1', family: 6 as const }];
    assert.equal(isPinned('2606:4700::1', pinned), true);
    assert.equal(isPinned('2606:4700::2', pinned), false);
    assert.equal(isPinned(undefined, pinned), false);
  });
});

describe('SSRF: redirects', () => {
  it('never follows a redirect, wherever it points', async (t) => {
    const trap = await startHttpServer(t, (_req, res) => res.end('secrets'));
    const locations = [
      `http://127.0.0.1:${trap.port}/`,
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://[::1]/',
      '//internal.corp/path',
    ];
    const origin = await startHttpServer(t, (req, res) => {
      const [, status, index] = req.url!.split('/');
      res.writeHead(Number(status), { Location: locations[Number(index)] }).end();
    });
    const connects = watchConnects(t);
    const engine = createLabEngine(); // even with loopback allowed, the trap must not be visited

    let checks = 0;
    for (const status of [301, 302, 303, 307, 308]) {
      for (const index of locations.keys()) {
        const result = await engine.check(target(`http://127.0.0.1:${origin.port}/${status}/${index}`));
        checks += 1;
        assert.equal(result.errorType, 'HTTP_STATUS');
        assert.equal(result.statusCode, status);
        assert.doesNotMatch(result.errorMessage!, /169\.254|internal|http:/, 'the redirect target is not repeated');
      }
    }
    assert.equal(trap.connectionCount(), 0);
    assert.equal(connects.mock.callCount(), checks, 'exactly one connection per check');
  });

  it('can treat a redirect as the expected answer, still without following it', async (t) => {
    const trap = await startHttpServer(t, (_req, res) => res.end());
    const origin = await startHttpServer(t, (_req, res) => res.writeHead(302, { Location: `http://127.0.0.1:${trap.port}/` }).end());
    const result = await createLabEngine().check(target(`http://127.0.0.1:${origin.port}/`, { expectedStatus: 302 }));
    assert.equal(result.success, true);
    assert.equal(trap.connectionCount(), 0);
  });
});

describe('SSRF: proxies', () => {
  it('ignores proxy environment variables - a proxy would resolve the name itself', async (t) => {
    const proxy = await startHttpServer(t, (_req, res) => res.end('from the proxy'));
    const server = await startHttpServer(t, (_req, res) => res.writeHead(204).end());
    const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'NODE_USE_ENV_PROXY'];
    const before = names.map((name) => [name, process.env[name]] as const);
    t.after(() => {
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    for (const name of names) process.env[name] = name === 'NODE_USE_ENV_PROXY' ? '1' : `http://127.0.0.1:${proxy.port}`;

    const result = await createLabEngine().check(target(`http://127.0.0.1:${server.port}/`, { expectedStatus: 204 }));
    assert.equal(result.success, true, result.errorMessage ?? '');
    assert.equal(proxy.connectionCount(), 0);
  });
});
