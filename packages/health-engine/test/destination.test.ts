import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseDestination } from '../src/destination.js';
import { CheckFailure } from '../src/errors.js';

const failureOf = (url: string) => {
  try {
    parseDestination(url);
  } catch (error) {
    assert.ok(error instanceof CheckFailure, `unexpected ${String(error)}`);
    return error.type;
  }
  return null;
};

describe('parsing a monitor URL', () => {
  it('splits a URL into what the request needs', () => {
    assert.deepEqual(parseDestination('https://Api.Example.com:8443/v1/health?full=1&x=%20y#section'), {
      secure: true,
      hostname: 'api.example.com',
      isAddress: false,
      port: 8443,
      path: '/v1/health?full=1&x=%20y',
    });
  });

  it('knows the default ports and the default path', () => {
    const http = parseDestination('http://example.com');
    assert.deepEqual([http.secure, http.port, http.path], [false, 80, '/']);
    const https = parseDestination('https://example.com');
    assert.deepEqual([https.secure, https.port, https.path], [true, 443, '/']);
  });

  it('removes IPv6 brackets and a trailing dot, and converts international names', () => {
    assert.deepEqual(parseDestination('http://[2606:4700:4700::1111]:8080/').hostname, '2606:4700:4700::1111');
    assert.equal(parseDestination('http://[2606:4700:4700::1111]/').isAddress, true);
    assert.equal(parseDestination('http://example.com./').hostname, 'example.com');
    assert.equal(parseDestination('https://bücher.example/').hostname, 'xn--bcher-kva.example');
  });

  it('recognises an IPv4 address however it is spelled, so the address policy always sees it', () => {
    const spellings = ['127.0.0.1', '127.1', '2130706433', '0x7f000001', '0x7f.1', '0177.0.0.1', '%31%32%37.0.0.1', '１２７.０.０.１', '127.0.0.1.'];
    for (const spelling of spellings) {
      const { hostname, isAddress } = parseDestination(`http://${spelling}/`);
      assert.deepEqual([hostname, isAddress], ['127.0.0.1', true], spelling);
    }
  });
});

describe('refusing a monitor URL', () => {
  it('refuses everything that is not a clean http(s) URL', () => {
    const invalid = [
      '', 'example.com', '/health', '//example.com', 'ftp://example.com', 'file:///etc/passwd', 'gopher://example.com', 'javascript:alert(1)',
      'data:text/plain,x', 'ws://example.com', 'http:example.com', 'http:/example.com', 'http://', 'https:///', 'http://exa mple.com', ' http://example.com',
      'http://example.com\n', 'http://example.com/\r\nX-Injected: 1', 'http://example.com\t/', 'http:\\\\example.com', 'http://example.com\\@evil.com',
      'http://example.com:99999/', 'http://example.com:0/', 'http://example.com:abc/', 'http://[::1', 'http://256.256.256.256/', `http://example.com/${'a'.repeat(2048)}`,
    ];
    for (const url of invalid) assert.equal(failureOf(url), 'INVALID_URL', JSON.stringify(url.slice(0, 60)));
    assert.equal(failureOf(undefined as unknown as string), 'INVALID_URL', 'not even a string');
  });

  it('refuses embedded credentials', () => {
    for (const url of ['http://user:pass@example.com/', 'http://user@example.com/', 'http://@example.com/', 'https://example.com@evil.com/', 'http://:@example.com/']) {
      assert.equal(failureOf(url), 'INVALID_URL', url);
    }
    assert.equal(failureOf('https://example.com/users/@me'), null, 'an @ in the path is harmless');
  });

  it('refuses names that only exist inside a machine or a local network', () => {
    const internal = [
      'localhost', 'LOCALHOST', 'localhost.', 'app.localhost', 'printer.local', 'nas.lan', 'db.internal', 'metadata.google.internal',
      'wiki.intranet', 'server.localdomain', 'router.home.arpa', 'redis', 'kubernetes',
    ];
    for (const name of internal) assert.equal(failureOf(`http://${name}:8080/`), 'BLOCKED_DESTINATION', name);
    for (const name of ['localhost.example.com', 'internal.example.com', 'mylocal.com', 'lan.example']) {
      assert.equal(failureOf(`http://${name}/`), null, `${name} is an ordinary public name`);
    }
  });
});
