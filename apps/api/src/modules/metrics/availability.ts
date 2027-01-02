import type { CheckErrorType } from '@pulsewatch/health-engine';

/**
 * What a failed check says about the monitored endpoint.
 *
 *  - `unavailable`: the check reached out to the endpoint and did not get what it should have.
 *    Counts against uptime.
 *  - `excluded`: the check says nothing about whether the endpoint was up: the monitor is set up
 *    in a way that forbids the request, or the fault was on our side. Left out of the percentages.
 *
 * `Record<CheckErrorType, ...>` makes this list complete by construction: a new error type in the
 * health engine does not compile until it is classified here.
 */
export const ERROR_TYPE_ELIGIBILITY: Readonly<Record<CheckErrorType, 'unavailable' | 'excluded'>> = {
  // The endpoint answered, with the wrong status code.
  HTTP_STATUS: 'unavailable',
  // No answer in time, whichever step was slow (DNS, connect, TLS or response).
  TIMEOUT: 'unavailable',
  CONNECTION_REFUSED: 'unavailable',
  CONNECTION_RESET: 'unavailable',
  // The next three can also be caused by a fault near the worker (its network, its DNS server).
  // Checks from one location cannot tell the difference; a visitor would have failed too.
  NETWORK_UNREACHABLE: 'unavailable',
  DNS_FAILURE: 'unavailable',
  TLS_ERROR: 'unavailable',
  INVALID_RESPONSE: 'unavailable',
  // The endpoint was never contacted.
  INVALID_CONFIG: 'excluded',
  INVALID_URL: 'excluded',
  BLOCKED_DESTINATION: 'excluded',
  // A bug or resource problem in PulseWatch.
  INTERNAL_ERROR: 'excluded',
};

/**
 * The failures that count as downtime. A failed check whose type is not in this list (excluded,
 * missing, or unknown because something else wrote it) is never counted as downtime.
 */
export const UNAVAILABLE_ERROR_TYPES = Object.entries(ERROR_TYPE_ELIGIBILITY)
  .filter(([, eligibility]) => eligibility === 'unavailable')
  .map(([errorType]) => errorType);
