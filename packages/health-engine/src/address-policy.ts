import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

/**
 * Decides which IP addresses the engine may connect to. This is the heart of the SSRF protection.
 *
 * It is an ALLOW-list: an address is accepted only if we can positively say "this is a normal
 * public internet address". Anything unknown, unparseable or special is refused.
 *
 * The classification comes from `ipaddr.js` (maintained tables of the IANA special-purpose
 * registries). Three things are added on top, because the library alone would let them through:
 *
 *  1. IPv6 must be inside 2000::/3, the only block IANA has allocated for public unicast. The
 *     library calls every address it has no entry for "unicast", which includes `::7f00:1` (the
 *     obsolete IPv4-compatible spelling of 127.0.0.1) and all unallocated space.
 *  2. NAT64 addresses (64:ff9b::/96) carry an IPv4 address in their last 32 bits, and a gateway
 *     forwards the traffic there. They are judged by that inner IPv4 address.
 *  3. A few addresses that are formally public but are internal platform services.
 */

export type AddressVerdict = { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/** Receives an IP address exactly as the resolver returned it. */
export type AddressPolicy = (address: string) => AddressVerdict;

const ALLOWED: AddressVerdict = { allowed: true };
const blocked = (reason: string): AddressVerdict => ({ allowed: false, reason });

const GLOBAL_UNICAST_V6 = ipaddr.IPv6.parseCIDR('2000::/3');
const NAT64_WELL_KNOWN = ipaddr.IPv6.parseCIDR('64:ff9b::/96');

/**
 * Azure's "WireServer": reachable from every Azure VM, serves platform configuration, and uses a
 * public-looking address. Other clouds use link-local or private addresses for the same purpose
 * (169.254.169.254, 100.100.100.200, 192.0.0.192, fd00:ec2::254), which are refused already.
 */
const PLATFORM_ADDRESSES: ReadonlySet<string> = new Set(['168.63.129.16']);

/** Allows public unicast addresses only. The engine's default, and what production must use. */
export const publicAddressPolicy: AddressPolicy = (address) => {
  // Node's own strict check first: `ipaddr.js` also parses "0x7f.1", "127.1" and "2130706433".
  if (isIP(address) === 0) return blocked('invalid');

  const parsed = ipaddr.parse(address);
  return parsed instanceof ipaddr.IPv4 ? judgeIPv4(parsed) : judgeIPv6(parsed);
};

function judgeIPv4(address: ipaddr.IPv4): AddressVerdict {
  const range = address.range();
  if (range !== 'unicast') return blocked(range);
  if (PLATFORM_ADDRESSES.has(address.toString())) return blocked('platformService');
  return ALLOWED;
}

function judgeIPv6(address: ipaddr.IPv6): AddressVerdict {
  if (address.zoneId) return blocked('scoped'); // "fe80::1%eth0": only meaningful on a local link

  if (address.match(NAT64_WELL_KNOWN)) {
    return judgeIPv4(new ipaddr.IPv4(address.toByteArray().slice(12)));
  }

  // Includes IPv4-mapped addresses (::ffff:a.b.c.d). They are refused even when the inner IPv4
  // address is public: no real DNS record contains one, and systems disagree on how to treat them.
  const range = address.range();
  if (range !== 'unicast') return blocked(range);
  if (!address.match(GLOBAL_UNICAST_V6)) return blocked('unallocated');
  return ALLOWED;
}
