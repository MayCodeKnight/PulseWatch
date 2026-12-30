/**
 * Stable, machine-readable failure categories.
 *
 * These strings are stored in `Check.errorType` and will be read by later features (history,
 * incidents, alerts). Treat them like an API: add new ones if needed, never rename or reuse one.
 */
export const CHECK_ERROR_TYPES = [
  'INVALID_CONFIG', //       the monitor's timeout or expected status is unusable
  'INVALID_URL', //          the URL is malformed, not http(s), or contains credentials
  'BLOCKED_DESTINATION', //  the target is not a public internet address (SSRF protection)
  'DNS_FAILURE', //          the host name could not be resolved
  'CONNECTION_REFUSED', //   nothing is listening on that port
  'CONNECTION_RESET', //     the server closed the connection before sending a response
  'NETWORK_UNREACHABLE', //  no route to the host
  'TIMEOUT', //              the whole check took longer than the monitor's timeout
  'TLS_ERROR', //            the certificate was not acceptable or the handshake failed
  'INVALID_RESPONSE', //     the server answered with something that is not valid HTTP
  'HTTP_STATUS', //          a valid response, but not with the expected status code
  'INTERNAL_ERROR', //       a bug or a problem on our side - says nothing about the target
] as const;

export type CheckErrorType = (typeof CHECK_ERROR_TYPES)[number];

/** The part of a monitor the engine needs. A Prisma `Monitor` row can be passed as it is. */
export interface HealthCheckTarget {
  readonly id: string;
  readonly url: string;
  readonly timeoutMs: number;
  readonly expectedStatus: number;
}

/** One finished check. The fields match the `Check` table one to one. */
export interface HealthCheckResult {
  readonly monitorId: string;
  /** Wall-clock time at which the check started. */
  readonly checkedAt: Date;
  /** null when no HTTP response was received. */
  readonly statusCode: number | null;
  /**
   * Milliseconds from the start of the check (before DNS) until the response headers arrived, or
   * until the failure was detected. null when the target was never contacted.
   */
  readonly latencyMs: number | null;
  readonly success: boolean;
  /** null when the check succeeded. */
  readonly errorType: CheckErrorType | null;
  /** A fixed, human-readable sentence. Never contains raw error text, IP addresses or URLs. */
  readonly errorMessage: string | null;
}
