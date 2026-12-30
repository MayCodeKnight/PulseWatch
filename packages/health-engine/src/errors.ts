import type { CheckErrorType } from './types.js';

/**
 * A check that failed for a known reason. `message` is always one of our own fixed sentences, so
 * it is safe to store and to show to the monitor's owner.
 */
export class CheckFailure extends Error {
  override readonly name = 'CheckFailure';

  constructor(
    readonly type: CheckErrorType,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

type Failure = readonly [type: CheckErrorType, message: string];

const RESET: Failure = ['CONNECTION_RESET', 'The server closed the connection before sending a response'];
const UNREACHABLE: Failure = ['NETWORK_UNREACHABLE', 'The host could not be reached over the network'];

const CONNECTION_FAILURES: Readonly<Record<string, Failure>> = {
  ECONNREFUSED: ['CONNECTION_REFUSED', 'The server refused the connection'],
  ECONNRESET: RESET,
  ECONNABORTED: RESET,
  EPIPE: RESET,
  ETIMEDOUT: ['TIMEOUT', 'The server did not accept the connection in time'],
  EHOSTUNREACH: UNREACHABLE,
  EHOSTDOWN: UNREACHABLE,
  ENETUNREACH: UNREACHABLE,
  ENETDOWN: UNREACHABLE,
  EADDRNOTAVAIL: UNREACHABLE,
};

const UNTRUSTED = 'The TLS certificate is self-signed or was issued by an untrusted authority';
const WRONG_NAME = 'The TLS certificate is not valid for this host name';
const UNVERIFIED = 'The TLS certificate could not be verified';

/** Certificate verification codes from OpenSSL, as documented for Node's `tls` module. */
const CERTIFICATE_FAILURES: Readonly<Record<string, string>> = {
  CERT_HAS_EXPIRED: 'The TLS certificate has expired',
  CERT_NOT_YET_VALID: 'The TLS certificate is not valid yet',
  CERT_REVOKED: 'The TLS certificate has been revoked',
  ERR_TLS_CERT_ALTNAME_INVALID: WRONG_NAME,
  HOSTNAME_MISMATCH: WRONG_NAME,
  DEPTH_ZERO_SELF_SIGNED_CERT: UNTRUSTED,
  SELF_SIGNED_CERT_IN_CHAIN: UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT: UNTRUSTED,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: UNTRUSTED,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: UNTRUSTED,
  CERT_UNTRUSTED: UNTRUSTED,
  CERT_REJECTED: UNVERIFIED,
  CERT_SIGNATURE_FAILURE: UNVERIFIED,
  CERT_CHAIN_TOO_LONG: UNVERIFIED,
  INVALID_CA: UNVERIFIED,
  INVALID_PURPOSE: UNVERIFIED,
  PATH_LENGTH_EXCEEDED: UNVERIFIED,
};

/**
 * When a host has several addresses and all of them fail, report the failure that says most about
 * the server. Example: a worker without IPv6 gets "unreachable" for the IPv6 address and "refused"
 * for the IPv4 one - "refused" is the useful answer.
 */
const MOST_INFORMATIVE_FIRST: readonly CheckErrorType[] = [
  'CONNECTION_REFUSED',
  'CONNECTION_RESET',
  'TIMEOUT',
  'NETWORK_UNREACHABLE',
];

/**
 * Turns whatever the network layer threw into a `CheckFailure`.
 *
 * Only `error.code` is ever used. Raw messages are deliberately dropped: Node's contain IP
 * addresses and ports ("connect ECONNREFUSED 10.0.0.5:5432") and certificate details.
 */
export function classifyError(error: unknown): CheckFailure {
  if (error instanceof CheckFailure) return error;

  if (error instanceof AggregateError && error.errors.length > 0) {
    const failures = error.errors.map(classifyError);
    for (const type of MOST_INFORMATIVE_FIRST) {
      const match = failures.find((failure) => failure.type === type);
      if (match) return match;
    }
    return failures[0]!;
  }

  const code = errorCode(error);

  const connection = lookUp(CONNECTION_FAILURES, code);
  if (connection) return new CheckFailure(...connection, { cause: error });

  const certificate = lookUp(CERTIFICATE_FAILURES, code);
  if (certificate) return new CheckFailure('TLS_ERROR', certificate, { cause: error });

  if (/^(ERR_TLS_|ERR_SSL_|ERR_OSSL_)|^EPROTO$/.test(code)) {
    return new CheckFailure('TLS_ERROR', 'The TLS handshake failed', { cause: error });
  }
  if (code.startsWith('HPE_')) {
    return new CheckFailure('INVALID_RESPONSE', 'The server did not send a valid HTTP response', { cause: error });
  }

  // Everything else (a bug, too many open files, ...) is our problem, not the target's.
  return new CheckFailure('INTERNAL_ERROR', 'The check could not be completed because of an internal error', {
    cause: error,
  });
}

/** `error.code` as a string, or '' - Node uses it for system, TLS and HTTP parser errors alike. */
export function errorCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : '';
}

/** Plain-object lookup that ignores inherited keys such as "constructor". */
function lookUp<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}
