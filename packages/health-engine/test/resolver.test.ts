import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createDnsResolver } from '../src/index.js';
import { startDnsServer } from './helpers/servers.js';

const never = new AbortController().signal;

describe('DNS resolver (against a local DNS server)', () => {
  it('returns every IPv4 and IPv6 address of a name', async (t) => {
    const dns = await startDnsServer(t, {
      'dual.example.com': { A: ['93.184.216.34', '10.0.0.5'], AAAA: ['2606:4700:0:0:0:0:0:1', 'fd00:0:0:0:0:0:0:1'] },
    });
    const addresses = await createDnsResolver({ servers: [dns.address] })('dual.example.com', never);

    assert.deepEqual([...addresses].sort(), ['10.0.0.5', '2606:4700::1', '93.184.216.34', 'fd00::1'], 'including the private ones');
    assert.deepEqual(dns.queries.sort(), ['A dual.example.com', 'AAAA dual.example.com']);
  });

  it('is satisfied with one address family', async (t) => {
    const dns = await startDnsServer(t, { 'v4.example.com': { A: ['8.8.8.8'] }, 'v6.example.com': { AAAA: ['2606:4700:0:0:0:0:0:1'] } });
    const resolve = createDnsResolver({ servers: [dns.address] });
    assert.deepEqual(await resolve('v4.example.com', never), ['8.8.8.8']);
    assert.deepEqual(await resolve('v6.example.com', never), ['2606:4700::1']);
  });

  it('distinguishes "no such name" from "the DNS server failed"', async (t) => {
    const SERVFAIL = 2;
    const dns = await startDnsServer(t, { 'empty.example.com': {}, 'broken.example.com': { rcode: SERVFAIL } });
    const resolve = createDnsResolver({ servers: [dns.address] });
    await assert.rejects(resolve('missing.example.com', never), { code: 'ENOTFOUND' });
    await assert.rejects(resolve('empty.example.com', never), { code: 'ENODATA' });
    await assert.rejects(resolve('broken.example.com', never), { code: 'ESERVFAIL' });
  });

  it('cancels its queries as soon as it is aborted', { timeout: 5_000 }, async (t) => {
    const dns = await startDnsServer(t, { 'dead.example.com': 'silent' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const startedAt = performance.now();
    await assert.rejects(createDnsResolver({ servers: [dns.address] })('dead.example.com', controller.signal), { code: 'ECANCELLED' });

    assert.ok(performance.now() - startedAt < 1_000, 'did not wait for the DNS timeout');
  });
});
