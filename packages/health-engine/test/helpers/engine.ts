import {
  createHealthCheckEngine,
  publicAddressPolicy,
  type AddressPolicy,
  type HealthCheckEngineOptions,
  type HealthCheckTarget,
  type Resolver,
} from '../../src/index.js';

/**
 * The production policy with ONE exception: this machine's own loopback addresses, because that is
 * where the test servers are. Everything else (10.0.0.0/8, 169.254.0.0/16, ...) stays blocked.
 * It exists only here, in test code.
 */
export const loopbackAllowed: AddressPolicy = (address) =>
  ['127.0.0.1', '127.0.0.2'].includes(address) ? { allowed: true } : publicAddressPolicy(address);

/** An engine that can reach the local test servers. */
export const createLabEngine = (options: HealthCheckEngineOptions = {}) =>
  createHealthCheckEngine({ resolver: fakeDns({}).resolver, addressPolicy: loopbackAllowed, ...options });

/** Fails the test run loudly if a check reaches for real DNS. */
export function fakeDns(records: Record<string, readonly string[] | (() => Promise<readonly string[]>)>) {
  const calls: string[] = [];
  const resolver: Resolver = async (hostname) => {
    calls.push(hostname);
    const answer = records[hostname];
    if (!answer) throw dnsError('ENOTFOUND');
    return typeof answer === 'function' ? answer() : answer;
  };
  return { resolver, calls };
}

export const dnsError = (code: string) => Object.assign(new Error(`query ${code} internal-name.corp`), { code });

export const target = (url: string, overrides: Partial<HealthCheckTarget> = {}): HealthCheckTarget => ({
  id: 'monitor-1',
  url,
  timeoutMs: 5_000,
  expectedStatus: 200,
  ...overrides,
});
