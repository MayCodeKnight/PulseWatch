import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findUrlProblem } from '../src/modules/monitors/monitor.url.js';

const MALFORMED = /valid absolute URL/;
const CHARACTERS = /spaces, control characters or backslashes/;
const PROTOCOL = /http:\/\/ or https:\/\//;
const CREDENTIALS = /username or password/;
const PRIVATE = /localhost, a private network/;

function assertRejected(cases: Array<[string, RegExp]>) {
  for (const [url, reason] of cases) {
    const problem = findUrlProblem(url);
    assert.ok(problem !== null, `should be rejected: ${JSON.stringify(url)}`);
    assert.match(problem, reason, `wrong reason for ${JSON.stringify(url)}: ${problem}`);
  }
}

describe('monitor URL validation (syntactic only - see monitor.url.ts for what it cannot do)', () => {
  it('accepts ordinary public http(s) URLs', () => {
    for (const url of [
      'https://example.com',
      'http://example.com',
      'https://example.com/health',
      'https://api.example.com:8443/v1/status?verbose=1#section',
      'HTTPS://EXAMPLE.COM/Path',
      'http://example.com.', // trailing dot = fully-qualified name
      'https://xn--bcher-kva.example/', // internationalised name (punycode)
      'http://8.8.8.8/',
      'https://[2606:4700:4700::1111]/', // public IPv6
      'http://93.184.216.34:8080/',
    ]) {
      assert.equal(findUrlProblem(url), null, `should be accepted: ${url}`);
    }
  });

  it('accepts public addresses right next to blocked ranges (the boundaries are exact)', () => {
    for (const url of [
      'http://11.0.0.1/', // just above 10/8
      'http://9.255.255.255/',
      'http://172.15.255.255/', // just below 172.16/12
      'http://172.32.0.1/', // just above it
      'http://100.63.255.255/', // just below 100.64/10
      'http://100.128.0.1/', // just above it
      'http://169.253.1.1/',
      'http://169.255.1.1/',
      'http://192.167.1.1/',
      'http://192.169.1.1/',
      'http://198.17.0.1/',
      'http://198.20.0.1/',
      'http://223.255.255.254/', // last address below multicast
      'http://126.255.255.255/',
      'http://128.0.0.1/',
    ]) {
      assert.equal(findUrlProblem(url), null, `should be accepted: ${url}`);
    }
  });

  it('rejects text that is not an absolute URL', () => {
    assertRejected([
      ['', MALFORMED],
      ['example.com', MALFORMED],
      ['www.example.com/health', MALFORMED],
      ['//example.com', MALFORMED],
      ['/health', MALFORMED],
      ['http://', MALFORMED],
      ['https://:443', MALFORMED],
      ['https://exa_mple .com', CHARACTERS],
      ['http://[::1', MALFORMED],
      ['http://example.com:99999', MALFORMED],
    ]);
  });

  it('rejects every protocol except http and https', () => {
    assertRejected([
      ['ftp://example.com/file', PROTOCOL],
      ['file:///etc/passwd', PROTOCOL],
      ['javascript:alert(1)', PROTOCOL],
      ['data:text/html,<script>1</script>', PROTOCOL],
      ['ws://example.com', PROTOCOL],
      ['wss://example.com', PROTOCOL],
      ['gopher://example.com', PROTOCOL],
      ['mailto:someone@example.com', PROTOCOL],
      // The URL parser would "repair" these into http URLs; we refuse them instead.
      ['http:example.com', PROTOCOL],
      ['HTTP:/example.com', PROTOCOL],
      ['https:\\\\example.com', CHARACTERS],
    ]);
  });

  it('rejects URLs with embedded credentials, however they are spelled', () => {
    assertRejected([
      ['http://user@example.com', CREDENTIALS],
      ['https://user:secret@example.com/path', CREDENTIALS],
      ['http://@example.com', CREDENTIALS],
      ['http://:@example.com', CREDENTIALS],
      ['http://:password@example.com', CREDENTIALS],
      ['https://example.com@evil.example/', CREDENTIALS], // looks like example.com, really goes to evil.example
      ['https://example.com:443@evil.example/', CREDENTIALS],
    ]);
  });

  it('rejects whitespace, control characters and backslashes that the URL parser would silently strip or rewrite', () => {
    assertRejected([
      [' http://example.com', CHARACTERS],
      ['http://example.com ', CHARACTERS],
      ['http://exa\tmple.com', CHARACTERS],
      ['http://example.com\n', CHARACTERS],
      ['http://example.com/\r\nHost: evil', CHARACTERS],
      ['http://example.com/\u0000', CHARACTERS],
      ['http://example.com\\@evil.example', CHARACTERS],
      ['http://example.com\\path', CHARACTERS],
    ]);
  });

  it('rejects localhost and local-only names', () => {
    assertRejected(
      [
        'http://localhost',
        'http://LOCALHOST:3000/',
        'http://localhost./', // trailing dot
        'http://app.localhost/',
        'http://printer.local/',
        'http://db.internal/',
        'http://metadata.google.internal/computeMetadata/v1/',
        'http://router.home.arpa/',
        'http://nas.lan/',
        'http://files.localdomain/',
        'http://intranet/', // single label: only resolvable through a local search domain
        'http://db:5432/',
      ].map((url): [string, RegExp] => [url, PRIVATE]),
    );
  });

  it('rejects private, loopback, link-local and reserved IPv4 addresses', () => {
    assertRejected(
      [
        'http://127.0.0.1/',
        'http://127.255.255.254/',
        'http://0.0.0.0/',
        'http://10.0.0.1/',
        'http://10.255.255.255/',
        'http://172.16.0.1/',
        'http://172.31.255.255/',
        'http://192.168.0.1/',
        'http://192.168.255.255/',
        'http://169.254.169.254/latest/meta-data/', // the cloud metadata address
        'http://100.64.0.1/', // carrier-grade NAT
        'http://100.127.255.255/',
        'http://192.0.0.1/',
        'http://192.0.2.1/',
        'http://198.18.0.1/',
        'http://198.19.255.255/',
        'http://198.51.100.1/',
        'http://203.0.113.1/',
        'http://224.0.0.1/',
        'http://239.255.255.255/',
        'http://240.0.0.1/',
        'http://255.255.255.255/',
      ].map((url): [string, RegExp] => [url, PRIVATE]),
    );
  });

  it('rejects obfuscated spellings of loopback / private IPv4 (the parser canonicalises them first)', () => {
    assertRejected(
      [
        'http://2130706433/', // 127.0.0.1 as one decimal number
        'http://0x7f000001/', // hex
        'http://0x7f.0.0.1/',
        'http://017700000001/', // octal
        'http://127.1/', // short form
        'http://127.0.1/',
        'http://0/', // 0.0.0.0
        'http://3232235777/', // 192.168.1.1
        'http://0xa9fea9fe/', // 169.254.169.254
        'http://167772161/', // 10.0.0.1
      ].map((url): [string, RegExp] => [url, PRIVATE]),
    );
  });

  it('rejects loopback, private and reserved IPv6 addresses, including IPv4 hidden inside them', () => {
    assertRejected(
      [
        'http://[::1]/',
        'http://[::]/',
        'http://[0:0:0:0:0:0:0:1]/',
        'http://[::ffff:127.0.0.1]/', // IPv4-mapped loopback
        'http://[::ffff:7f00:1]/',
        'http://[::ffff:10.0.0.1]/', // IPv4-mapped private
        'http://[::ffff:169.254.169.254]/',
        'http://[::127.0.0.1]/', // deprecated IPv4-compatible
        'http://[64:ff9b::7f00:1]/', // NAT64 -> 127.0.0.1
        'http://[64:ff9b::a00:1]/', // NAT64 -> 10.0.0.1
        'http://[2002:7f00:1::]/', // 6to4 -> 127.0.0.1
        'http://[2002:a9fe:a9fe::1]/', // 6to4 -> 169.254.169.254
        'http://[fe80::1]/',
        'http://[febf::1]/',
        'http://[fc00::1]/',
        'http://[fd12:3456:789a::1]/',
        'http://[fec0::1]/',
        'http://[ff02::1]/',
        'http://[2001:db8::1]/',
        'http://[2001::1]/', // Teredo
      ].map((url): [string, RegExp] => [url, PRIVATE]),
    );
  });

  it('accepts public IPv6 addresses next to the blocked ranges, and NAT64/6to4 of public IPv4', () => {
    for (const url of [
      'http://[2001:4860:4860::8888]/',
      'http://[2002:808:808::1]/', // 6to4 of 8.8.8.8
      'http://[64:ff9b::808:808]/', // NAT64 of 8.8.8.8
      'http://[::ffff:8.8.8.8]/', // IPv4-mapped public address
      'http://[fbff::1]/', // just below fc00::/7
      'http://[fe00::1]/', // between fc00::/7 and fe80::/10
      'http://[2003::1]/',
    ]) {
      assert.equal(findUrlProblem(url), null, `should be accepted: ${url}`);
    }
  });

  it('never echoes the submitted URL in its message (it may contain secrets)', () => {
    const marker = 'zq9-unique-marker';
    for (const url of [
      `http://user:${marker}@example.com`,
      `ftp://${marker}.example.com`,
      `http://${marker}.localhost/`,
      `http://${marker} bad`,
      `${marker}`,
      `http://10.0.0.1/${marker}`,
    ]) {
      const problem = findUrlProblem(url);
      assert.ok(problem !== null && !problem.includes(marker), `message echoed the input for ${url}`);
    }
  });

  it('documents its known blind spot: a DNS name that merely RESOLVES to a private address passes', () => {
    // Deliberate: syntactic validation cannot see DNS. The health-check engine must resolve the
    // name itself and re-check every address at connection time (see the note in monitor.url.ts).
    assert.equal(findUrlProblem('http://127.0.0.1.nip.io/'), null);
    assert.equal(findUrlProblem('http://internal-service.example.com/'), null);
  });
});
