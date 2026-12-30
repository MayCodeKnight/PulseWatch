import { Resolver as DnsClient } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { AddressPolicy } from './address-policy.js';
import type { Destination } from './destination.js';
import { CheckFailure, errorCode } from './errors.js';

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

/**
 * Turns a host name into ALL of its IPv4 and IPv6 addresses, or rejects.
 * Should stop working when `signal` aborts; the engine stops waiting for it in any case.
 */
export type Resolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;

const NAME_HAS_NO_ADDRESS: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA', 'EBADNAME']);

/**
 * The default resolver: asks the DNS servers directly for A (IPv4) and AAAA (IPv6) records.
 *
 * Why not `dns.lookup`, which `http.request` uses? It runs in a pool of only four threads that is
 * shared by the whole process, and it cannot be cancelled. A few monitors with a DNS server that
 * never answers would block the lookups of everybody else's checks. These queries use their own
 * sockets, are cancelled on timeout, and never consult /etc/hosts or local network discovery.
 *
 * `servers` defaults to the ones configured in the operating system.
 */
export function createDnsResolver(options: { servers?: readonly string[] } = {}): Resolver {
  return async (hostname, signal) => {
    const client = new DnsClient({ timeout: 2_000, tries: 3 });
    if (options.servers) client.setServers(options.servers);

    const cancel = () => client.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      const answers = await Promise.allSettled([client.resolve4(hostname), client.resolve6(hostname)]);
      const addresses = answers.flatMap((answer) => (answer.status === 'fulfilled' ? answer.value : []));
      // One family is enough (most hosts have no IPv6). It is also safe if the other query failed:
      // we can only ever connect to addresses we have seen and checked.
      if (addresses.length > 0) return addresses;

      const errors = answers.flatMap((answer) => (answer.status === 'rejected' ? [answer.reason as unknown] : []));
      throw errors.find((error) => !NAME_HAS_NO_ADDRESS.has(errorCode(error))) ?? errors[0];
    } finally {
      signal.removeEventListener('abort', cancel);
    }
  };
}

/**
 * Second gate, and the one that matters: find out where the destination really is, and refuse it
 * unless every single address is allowed.
 *
 * "Every" is deliberate. With a mixed answer (one public, one private address) it would be tempting
 * to keep the public one, but a name that points into a private network is either misconfigured or
 * hostile, and neither should be contacted.
 *
 * The returned list is the only thing the connection may use afterwards - see `probe.ts`.
 */
export async function resolveDestination(
  destination: Destination,
  options: { resolver: Resolver; policy: AddressPolicy; signal: AbortSignal },
): Promise<readonly ResolvedAddress[]> {
  const addresses = destination.isAddress
    ? [destination.hostname]
    : await resolveName(destination.hostname, options.resolver, options.signal);

  return addresses.map((address) => {
    const family = isIP(address);
    if (family === 0 || !options.policy(address).allowed) {
      // Which address it was, and why, stays out of the message: for an internal DNS name that
      // would tell an outsider about the network behind it.
      throw new CheckFailure('BLOCKED_DESTINATION', 'The destination is not a public internet address');
    }
    return { address, family: family as 4 | 6 };
  });
}

async function resolveName(hostname: string, resolver: Resolver, signal: AbortSignal): Promise<readonly string[]> {
  const noAddress = 'DNS lookup failed: the host name does not exist or has no address';
  try {
    const addresses = await untilAborted(() => resolver(hostname, signal), signal);
    if (addresses.length > 0) return addresses;
  } catch (error) {
    // Any error with a code is a DNS problem here - even ECONNREFUSED, which at this stage means
    // that the DNS server refused, not the monitored one. No code means a bug, not a DNS problem.
    const code = errorCode(error);
    if (signal.aborted || code === '') throw error;
    if (!NAME_HAS_NO_ADDRESS.has(code)) {
      throw new CheckFailure('DNS_FAILURE', 'DNS lookup failed: the DNS server gave no usable answer', { cause: error });
    }
  }
  throw new CheckFailure('DNS_FAILURE', noAddress);
}

/**
 * Waits for `operation`, but gives up as soon as `signal` aborts, even if the operation ignores
 * the signal. Both outcomes of the promise are handled, so a late failure cannot become an
 * unhandled rejection, and the abort listener is removed either way.
 */
function untilAborted<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const pending = operation();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}
