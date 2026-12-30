import { publicAddressPolicy, type AddressPolicy } from './address-policy.js';
import { startDeadline, type Deadline } from './deadline.js';
import { parseDestination } from './destination.js';
import { CheckFailure, classifyError } from './errors.js';
import { probe, type Phase } from './probe.js';
import { createDnsResolver, resolveDestination, type Resolver } from './resolver.js';
import type { CheckErrorType, HealthCheckResult, HealthCheckTarget } from './types.js';

export interface Clock {
  /** Wall-clock time, for the timestamp of a check. */
  now(): Date;
  /**
   * Milliseconds from a clock that only moves forward, for measuring. `Date.now()` would be wrong
   * here: when the system time is corrected during a check, latency could even become negative.
   */
  monotonic(): number;
}

export interface HealthCheckEngineOptions {
  /** Default: A and AAAA queries to the DNS servers configured in the operating system. */
  readonly resolver?: Resolver;
  /**
   * Which IP addresses may be contacted. Default: public internet addresses only.
   * SECURITY: a looser policy re-opens SSRF. The tests use one to reach their own local servers;
   * production code must keep the default.
   */
  readonly addressPolicy?: AddressPolicy;
  /** PEM certificates to trust in addition to Node's list. Verification itself cannot be disabled. */
  readonly extraCaCertificates?: readonly string[];
  /** How much of a response body may be received before the connection is closed. */
  readonly maxBodyBytes?: number;
  readonly clock?: Clock;
  /** For logging: receives the original error behind an INTERNAL_ERROR result. */
  readonly onInternalError?: (error: unknown, monitorId: string) => void;
}

export interface HealthCheckEngine {
  /**
   * Runs one check. Never rejects: every outcome, including a bug in the engine, is a result.
   * Safe to call concurrently - checks share no state.
   */
  check(target: HealthCheckTarget): Promise<HealthCheckResult>;
}

/** Upper bound for any check, whatever the database says, so that no check can hang for long. */
export const MAX_TIMEOUT_MS = 60_000;

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

const systemClock: Clock = { now: () => new Date(), monotonic: () => performance.now() };

/** For these the target was never contacted, so there is no meaningful latency. */
const NOT_MEASURED: ReadonlySet<CheckErrorType> = new Set([
  'INVALID_CONFIG',
  'INVALID_URL',
  'BLOCKED_DESTINATION',
  'INTERNAL_ERROR',
]);

const PHASE_TEXT: Readonly<Record<Phase, string>> = {
  resolve: 'resolving the host name',
  connect: 'connecting',
  tls: 'negotiating TLS',
  response: 'waiting for the response',
};

export function createHealthCheckEngine(options: HealthCheckEngineOptions = {}): HealthCheckEngine {
  const {
    resolver = createDnsResolver(),
    addressPolicy = publicAddressPolicy,
    extraCaCertificates = [],
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
    clock = systemClock,
  } = options;

  return {
    async check(target) {
      const checkedAt = clock.now();
      const startedAt = clock.monotonic();
      const elapsedMs = (until: number) => Math.max(0, Math.round(until - startedAt));

      let phase: Phase = 'resolve';
      let deadline: Deadline | undefined;

      try {
        const { timeoutMs, expectedStatus } = readLimits(target);
        deadline = startDeadline(timeoutMs);
        const { signal } = deadline;

        const destination = parseDestination(target.url);
        const addresses = await resolveDestination(destination, { resolver, policy: addressPolicy, signal });

        phase = 'connect';
        const { statusCode, receivedAt } = await probe({
          destination,
          addresses,
          signal,
          timeoutMs,
          maxBodyBytes,
          extraCaCertificates,
          monotonic: () => clock.monotonic(),
          onPhase: (next) => (phase = next),
        });

        const success = statusCode === expectedStatus;
        return {
          monitorId: target.id,
          checkedAt,
          statusCode,
          latencyMs: elapsedMs(receivedAt),
          success,
          errorType: success ? null : 'HTTP_STATUS',
          errorMessage: success ? null : `Expected HTTP status ${expectedStatus} but received ${statusCode}`,
        };
      } catch (error) {
        // Ask the deadline first: aborting tears the connection down, and the error that causes
        // ("socket hang up") is only a symptom of the timeout.
        const failure = deadline?.signal.aborted
          ? new CheckFailure('TIMEOUT', `No response within ${deadline.timeoutMs} ms (while ${PHASE_TEXT[phase]})`)
          : classifyError(error);

        if (failure.type === 'INTERNAL_ERROR') void report(options.onInternalError, failure.cause, target.id);

        return {
          monitorId: target.id,
          checkedAt,
          statusCode: null,
          latencyMs: NOT_MEASURED.has(failure.type) ? null : elapsedMs(clock.monotonic()),
          success: false,
          errorType: failure.type,
          errorMessage: failure.message,
        };
      } finally {
        deadline?.dispose();
      }
    },
  };
}

/** The API validates these too; a value that slipped past it must not break or block the engine. */
function readLimits(target: HealthCheckTarget): { timeoutMs: number; expectedStatus: number } {
  const { timeoutMs, expectedStatus } = target;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new CheckFailure('INVALID_CONFIG', 'The monitor timeout is not a positive whole number');
  }
  if (!Number.isInteger(expectedStatus) || expectedStatus < 100 || expectedStatus > 599) {
    throw new CheckFailure('INVALID_CONFIG', 'The expected status is not a valid HTTP status code');
  }
  return { timeoutMs: Math.min(timeoutMs, MAX_TIMEOUT_MS), expectedStatus };
}

/** Logging must never turn a finished check into a crash, whether it throws or rejects. */
async function report(listener: HealthCheckEngineOptions['onInternalError'], error: unknown, monitorId: string) {
  try {
    await listener?.(error, monitorId);
  } catch {
    // ignored on purpose
  }
}
