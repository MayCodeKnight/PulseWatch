import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { createLabEngine, fakeDns, target } from './helpers/engine.js';
import { createSelfSigned, createTestCa, daysFromNow, type IssuedCertificate } from './helpers/pki.js';
import { startHttpServer, startHttpsServer, startTcpServer } from './helpers/servers.js';

const ca = createTestCa();
// Valid for this NAME only - deliberately not for 127.0.0.1, the address we actually connect to.
const certificate = ca.issue({ commonName: 'secure.example.com', dnsNames: ['secure.example.com'] });

const dns = () => fakeDns({ 'secure.example.com': ['127.0.0.1'], 'other.example.com': ['127.0.0.1'] }).resolver;
const trustingEngine = () => createLabEngine({ resolver: dns(), extraCaCertificates: [ca.cert] });

async function serve(t: TestContext, cert: IssuedCertificate = certificate) {
  let requests = 0;
  const server = await startHttpsServer(t, cert, (_req, res) => {
    requests += 1;
    res.end('ok');
  });
  return { ...server, requests: () => requests };
}

async function assertTlsError(t: TestContext, cert: IssuedCertificate, message: RegExp, engine = trustingEngine()) {
  const server = await serve(t, cert);
  const result = await engine.check(target(`https://secure.example.com:${server.port}/`));
  assert.equal(result.errorType, 'TLS_ERROR', result.errorMessage ?? 'the check succeeded');
  assert.match(result.errorMessage!, message);
  assert.equal(result.statusCode, null);
  assert.equal(typeof result.latencyMs, 'number');
  assert.equal(server.requests(), 0, 'no request is sent over an unverified connection');
}

describe('HTTPS', () => {
  it('connects to the validated address while verifying the certificate against the host name', async (t) => {
    const server = await serve(t);
    const result = await trustingEngine().check(target(`https://secure.example.com:${server.port}/`));

    assert.equal(result.success, true, result.errorMessage ?? '');
    assert.equal(result.statusCode, 200);
    assert.deepEqual(server.serverNames, ['secure.example.com'], 'SNI carries the name');
    await server.allConnectionsClosed();
  });

  it('does a full handshake and a full certificate check every time', async (t) => {
    const server = await serve(t);
    const engine = trustingEngine();
    for (let i = 0; i < 3; i += 1) assert.equal((await engine.check(target(`https://secure.example.com:${server.port}/`))).success, true);
    assert.equal(server.connectionCount(), 3);
  });
});

describe('TLS failures', () => {
  it('certificate for a different host name', async (t) => {
    const server = await serve(t);
    const result = await trustingEngine().check(target(`https://other.example.com:${server.port}/`));
    assert.equal(result.errorType, 'TLS_ERROR');
    assert.match(result.errorMessage!, /not valid for this host name/);
    assert.doesNotMatch(result.errorMessage!, /secure\.example\.com/, 'certificate details are not repeated');
    assert.equal(server.requests(), 0);
  });

  it('an IP address URL is verified against the address', async (t) => {
    const server = await serve(t);
    const result = await trustingEngine().check(target(`https://127.0.0.1:${server.port}/`));
    assert.match(result.errorMessage!, /not valid for this host name/);
  });

  it('untrusted issuer', async (t) => {
    await assertTlsError(t, certificate, /untrusted authority/, createLabEngine({ resolver: dns() }));
  });

  it('self-signed certificate', async (t) => {
    const selfSigned = createSelfSigned({ commonName: 'secure.example.com', dnsNames: ['secure.example.com'] });
    await assertTlsError(t, selfSigned, /self-signed/);
  });

  it('expired certificate', async (t) => {
    const expired = ca.issue({ commonName: 'x', dnsNames: ['secure.example.com'], validFrom: daysFromNow(-10), validTo: daysFromNow(-1) });
    await assertTlsError(t, expired, /has expired/);
  });

  it('certificate that is not valid yet', async (t) => {
    const early = ca.issue({ commonName: 'x', dnsNames: ['secure.example.com'], validFrom: daysFromNow(1), validTo: daysFromNow(10) });
    await assertTlsError(t, early, /not valid yet/);
  });

  it('verification cannot be switched off from the environment', async (t) => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    t.after(() => {
      if (before === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = before;
    });
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
    await assertTlsError(t, createSelfSigned({ commonName: 'x', dnsNames: ['secure.example.com'] }), /self-signed/);
  });

  it('a server that does not speak TLS at all', async (t) => {
    const server = await startHttpServer(t, (_req, res) => res.end());
    const result = await createLabEngine().check(target(`https://127.0.0.1:${server.port}/`));
    assert.equal(result.errorType, 'TLS_ERROR', result.errorMessage ?? '');
    assert.match(result.errorMessage!, /handshake failed/);
  });

  it('a handshake that never finishes counts against the same timeout', async (t) => {
    const server = await startTcpServer(t, (socket) => socket.resume());
    const result = await createLabEngine().check(target(`https://127.0.0.1:${server.port}/`, { timeoutMs: 300 }));
    assert.equal(result.errorType, 'TIMEOUT');
    assert.match(result.errorMessage!, /while negotiating TLS/);
    await server.allConnectionsClosed();
  });
});
