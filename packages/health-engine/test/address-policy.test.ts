import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { publicAddressPolicy } from '../src/index.js';

const isAllowed = (address: string) => publicAddressPolicy(address).allowed;

describe('public address policy: what may be contacted', () => {
  it('allows ordinary public addresses', () => {
    for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001::1']) {
      assert.equal(isAllowed(address), true, address);
    }
  });

  // First and last address of every special-purpose IPv4 block, and their public neighbours.
  const ipv4Blocks: Array<[name: string, first: string, last: string, before: string | null, after: string | null]> = [
    ['this network 0.0.0.0/8', '0.0.0.0', '0.255.255.255', null, '1.0.0.0'],
    ['private 10.0.0.0/8', '10.0.0.0', '10.255.255.255', '9.255.255.255', '11.0.0.0'],
    ['carrier-grade NAT 100.64.0.0/10', '100.64.0.0', '100.127.255.255', '100.63.255.255', '100.128.0.0'],
    ['loopback 127.0.0.0/8', '127.0.0.0', '127.255.255.255', '126.255.255.255', '128.0.0.0'],
    ['link-local 169.254.0.0/16', '169.254.0.0', '169.254.255.255', '169.253.255.255', '169.255.0.0'],
    ['private 172.16.0.0/12', '172.16.0.0', '172.31.255.255', '172.15.255.255', '172.32.0.0'],
    ['protocol assignments 192.0.0.0/24', '192.0.0.0', '192.0.0.255', '191.255.255.255', '192.0.1.0'],
    ['documentation 192.0.2.0/24', '192.0.2.0', '192.0.2.255', '192.0.1.255', '192.0.3.0'],
    ['private 192.168.0.0/16', '192.168.0.0', '192.168.255.255', '192.167.255.255', '192.169.0.0'],
    ['benchmarking 198.18.0.0/15', '198.18.0.0', '198.19.255.255', '198.17.255.255', '198.20.0.0'],
    ['documentation 198.51.100.0/24', '198.51.100.0', '198.51.100.255', '198.51.99.255', '198.51.101.0'],
    ['documentation 203.0.113.0/24', '203.0.113.0', '203.0.113.255', '203.0.112.255', '203.0.114.0'],
    ['multicast 224.0.0.0/4', '224.0.0.0', '239.255.255.255', '223.255.255.255', null],
    ['reserved 240.0.0.0/4 and broadcast', '240.0.0.0', '255.255.255.255', null, null],
  ];
  for (const [name, first, last, before, after] of ipv4Blocks) {
    it(`blocks ${name}, exactly`, () => {
      assert.equal(isAllowed(first), false, `${first} (first)`);
      assert.equal(isAllowed(last), false, `${last} (last)`);
      if (before) assert.equal(isAllowed(before), true, `${before} (just before) is public`);
      if (after) assert.equal(isAllowed(after), true, `${after} (just after) is public`);
    });
  }

  it('blocks special-purpose IPv6 addresses', () => {
    const special = {
      '::': 'unspecified',
      '::1': 'loopback',
      'fc00::1': 'unique local (private)',
      'fd12:3456:789a::1': 'unique local (private)',
      'fe80::1': 'link-local',
      'febf:ffff::1': 'link-local, end of the block',
      'fec0::1': 'site-local (obsolete)',
      'ff02::1': 'multicast',
      '100::1': 'discard-only',
      '2001:db8::1': 'documentation',
      '3fff::1': 'documentation',
      '2001::1': 'Teredo tunnel',
      '2002:7f00:1::1': '6to4 tunnel, wraps 127.0.0.1',
      '2001:2::1': 'benchmarking',
      '5f00::1': 'segment routing',
    };
    for (const [address, name] of Object.entries(special)) assert.equal(isAllowed(address), false, `${address} (${name})`);
  });

  it('blocks IPv6 space that is not allocated at all, although the library calls it "unicast"', () => {
    for (const address of ['200::1', '1::1', '4000::1', '8000::1', 'e000::1', 'fbff::1']) {
      assert.equal(isAllowed(address), false, address);
    }
    assert.equal(isAllowed('3ffe:ffff::1'), true, 'the last addresses inside 2000::/3 are still fine');
  });
});

describe('public address policy: IPv4 addresses hidden inside IPv6', () => {
  it('blocks IPv4-mapped addresses in every spelling, even with a public address inside', () => {
    const mapped = [
      '::ffff:127.0.0.1', '::ffff:7f00:1', '0:0:0:0:0:ffff:7f00:1', '::FFFF:127.0.0.1',
      '::ffff:10.0.0.1', '::ffff:169.254.169.254', '::ffff:8.8.8.8',
    ];
    for (const address of mapped) assert.equal(isAllowed(address), false, address);
  });

  it('blocks the obsolete IPv4-compatible form (::127.0.0.1)', () => {
    for (const address of ['::127.0.0.1', '::7f00:1', '::a00:5', '::808:808']) assert.equal(isAllowed(address), false, address);
  });

  it('judges NAT64 addresses by the IPv4 address the gateway would forward to', () => {
    assert.equal(isAllowed('64:ff9b::8.8.8.8'), true, 'public inside: needed on IPv6-only networks');
    for (const address of ['64:ff9b::7f00:1', '64:ff9b::10.0.0.1', '64:ff9b::a9fe:a9fe', '64:ff9b::168.63.129.16']) {
      assert.equal(isAllowed(address), false, address);
    }
    assert.equal(isAllowed('64:ff9b:1::808:808'), false, 'local-use NAT64 prefix (RFC 8215)');
  });
});

describe('public address policy: cloud platforms and malformed input', () => {
  it('blocks the metadata services of the large cloud providers', () => {
    const metadata = {
      '169.254.169.254': 'AWS, GCP, Azure, DigitalOcean, ...',
      'fd00:ec2::254': 'AWS over IPv6',
      '100.100.100.200': 'Alibaba Cloud',
      '192.0.0.192': 'Oracle Cloud',
      '168.63.129.16': 'Azure WireServer - a public address by its number',
    };
    for (const [address, name] of Object.entries(metadata)) assert.equal(isAllowed(address), false, `${address} (${name})`);
    assert.equal(isAllowed('168.63.129.17'), true, 'only that single address');
  });

  it('blocks anything that is not a plainly written IP address', () => {
    const malformed = [
      '', ' ', 'localhost', 'example.com', '127.1', '2130706433', '0x7f.0.0.1', '0177.0.0.1', '8.8.8', '8.8.8.8.8',
      '256.1.1.1', ' 8.8.8.8', '8.8.8.8 ', '8.8.8.8/32', '8.8.8.8:80', '[2606:4700::1]', '2606:4700::1%eth0', 'fe80::1%lo',
    ];
    for (const address of malformed) assert.equal(isAllowed(address), false, JSON.stringify(address));
  });
});
