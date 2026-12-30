import { isIP } from 'node:net';
import { CheckFailure } from './errors.js';

/** A monitor URL, taken apart into exactly the pieces the request needs. */
export interface Destination {
  readonly secure: boolean;
  /** Without IPv6 brackets and without a trailing dot. */
  readonly hostname: string;
  /** True when the URL contains an IP address instead of a name, so there is nothing to resolve. */
  readonly isAddress: boolean;
  readonly port: number;
  /** Path and query string. The fragment (`#...`) is never sent to a server. */
  readonly path: string;
}

const MAX_URL_LENGTH = 2048;

/** Name suffixes that are reserved for local or internal networks. */
const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.localdomain',
  '.internal',
  '.intranet',
  '.lan',
  '.home.arpa',
] as const;

/**
 * First gate: looks only at the text of the URL.
 *
 * The API already validates URLs when a monitor is created. The engine checks again because it
 * must be safe on its own: a row may predate a rule, or have been written by something else.
 * This gate is not what stops SSRF - the check of the resolved addresses is. Refusing internal
 * names here just avoids even asking a DNS server about them.
 */
export function parseDestination(value: string): Destination {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_URL_LENGTH) throw invalidUrl();

  // The URL parser silently "repairs" these (it strips tabs and newlines, turns \ into /), so the
  // address it returns could differ from the one a person reads. Refuse instead.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(value)) throw invalidUrl();
  if (!/^https?:\/\//i.test(value)) throw invalidUrl();

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalidUrl();
  }

  // Look at the raw text too: `http://@host/` parses with empty credentials.
  const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1] ?? '';
  if (authority.includes('@') || url.username !== '' || url.password !== '') {
    throw new CheckFailure('INVALID_URL', 'The monitor URL must not contain a username or password');
  }
  if (url.port === '0') throw invalidUrl();

  // The parser has already normalised the host: lower case, punycode, and odd IPv4 spellings
  // (2130706433, 0x7f.1, 0177.0.0.1) all turned into 127.0.0.1.
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostname === '') throw invalidUrl();

  const isAddress = isIP(hostname) !== 0;
  if (!isAddress && isInternalName(hostname)) {
    throw new CheckFailure('BLOCKED_DESTINATION', 'The host name is reserved for local or internal networks');
  }

  const secure = url.protocol === 'https:';
  return {
    secure,
    hostname,
    isAddress,
    port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
    path: url.pathname + url.search,
  };
}

function isInternalName(hostname: string): boolean {
  // A name without a dot ("localhost", "db", "router") can only be found through the local
  // machine or the local network's search domains.
  return !hostname.includes('.') || INTERNAL_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
}

const invalidUrl = () => new CheckFailure('INVALID_URL', 'The monitor URL is not a valid http:// or https:// address');
