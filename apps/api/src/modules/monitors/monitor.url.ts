import { isIPv4 } from 'node:net';

/**
 * Syntactic validation of monitor URLs.
 *
 * ======================  THIS IS NOT COMPLETE SSRF PROTECTION  ======================
 * Monitor URLs will later be fetched by a background worker, on our servers, inside our
 * network. A hostile user could try to make that worker call something it should not:
 * a cloud metadata endpoint (http://169.254.169.254/), an internal admin page, the
 * database port... That attack is called SSRF (server-side request forgery).
 *
 * What this file does: looks only at the TEXT of the URL and rejects the obvious cases -
 * wrong protocol, embedded credentials, `localhost`-style names, and literal private /
 * loopback / link-local IP addresses (in every spelling the URL parser understands).
 * It does NOT resolve DNS and never makes a network request.
 *
 * What it cannot do - and therefore MUST be done by the future health-check engine before
 * any user-supplied URL is fetched:
 *  1. DNS names can point anywhere. `http://anything.attacker.com/` may resolve to
 *     127.0.0.1 or 10.0.0.5 (services like nip.io do exactly this on purpose). The worker
 *     must resolve the name itself and check EVERY resulting address against the same
 *     blocked ranges.
 *  2. DNS rebinding: a name can resolve to a public address when checked and a private one
 *     when connected. The check therefore has to happen at connection time, on the address
 *     actually used (e.g. a custom `lookup` / socket guard), not in a separate earlier step.
 *  3. Redirects: a public URL can answer `302 Location: http://169.254.169.254/`. Redirects
 *     must be disabled, or every hop re-validated the same way.
 *  4. The blocked ranges below are a best-effort list; the worker should use a maintained
 *     IP-range library and an allow-list mindset (only public unicast addresses).
 * ====================================================================================
 *
 * Why some inputs are rejected outright instead of "cleaned up": the WHATWG URL parser
 * silently repairs input (it strips tabs/newlines, turns `\` into `/`, accepts `http:host`).
 * We store the string exactly as the user sent it, so the text we validated must be the text
 * that is later fetched. Anything the parser would "fix" is refused instead.
 */

export const MAX_URL_LENGTH = 2048;

const REASONS = {
  malformed: 'must be a valid absolute URL such as https://example.com/health',
  characters: 'must not contain spaces, control characters or backslashes',
  protocol: 'must start with http:// or https://',
  credentials: 'must not contain a username or password',
  privateHost: 'must not point to localhost, a private network or another reserved address',
} as const;

/** Returns a human-readable reason why `value` is not acceptable, or null if it is. */
export function findUrlProblem(value: string): string | null {
  // Whitespace, control characters (incl. tab/CR/LF the parser would strip) and backslashes.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0020\u007f-\u009f\\]/.test(value)) return REASONS.characters;

  // Literal prefix check: `http:example.com` and `HTTP:/example.com` also parse as http URLs.
  if (!/^https?:\/\//i.test(value)) {
    // Distinguish "not a URL at all" from "a URL with the wrong scheme" for a clearer message.
    return /^[a-z][a-z0-9+.-]*:/i.test(value) ? REASONS.protocol : REASONS.malformed;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return REASONS.malformed;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return REASONS.protocol;

  // Credentials: look at the raw authority too, so `http://@host` and `http://:@host` are caught.
  const authority = /^https?:\/\/([^/?#]*)/i.exec(value)?.[1] ?? '';
  if (authority.includes('@') || url.username !== '' || url.password !== '') return REASONS.credentials;

  return isBlockedHost(url.hostname) ? REASONS.privateHost : null;
}

/**
 * `hostname` comes from the URL parser, which already canonicalises odd spellings:
 * `2130706433`, `0x7f.1` and `127.1` all arrive here as `127.0.0.1`, and IPv6 arrives
 * in brackets, lower-case and compressed (`[::ffff:7f00:1]`).
 */
function isBlockedHost(hostname: string): boolean {
  let host = hostname.toLowerCase();
  if (host.endsWith('.')) host = host.slice(0, -1); // `localhost.` is the same name

  if (host.startsWith('[') && host.endsWith(']')) return isBlockedIPv6(host.slice(1, -1));
  if (isIPv4(host)) return isBlockedIPv4(host.split('.').map(Number));

  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // Suffixes that are reserved for local / internal networks and never resolve on the public internet.
  if (['.local', '.localdomain', '.internal', '.intranet', '.lan', '.home.arpa'].some((suffix) => host.endsWith(suffix))) {
    return true;
  }
  // A name without any dot (`http://router/`, `http://db/`) is resolved through the local
  // network's search domains, i.e. it can only mean an internal machine.
  return !host.includes('.');
}

function isBlockedIPv4(octets: number[]): boolean {
  const [a = 0, b = 0, c = 0] = octets;
  return (
    a === 0 || // 0.0.0.0/8      "this network"
    a === 10 || // 10.0.0.0/8     private
    (a === 100 && b >= 64 && b <= 127) || // 100.64.0.0/10  carrier-grade NAT
    a === 127 || // 127.0.0.0/8    loopback
    (a === 169 && b === 254) || // 169.254.0.0/16 link-local (cloud metadata lives here)
    (a === 172 && b >= 16 && b <= 31) || // 172.16.0.0/12  private
    (a === 192 && b === 0 && (c === 0 || c === 2)) || // 192.0.0.0/24 and 192.0.2.0/24 (documentation)
    (a === 192 && b === 168) || // 192.168.0.0/16 private
    (a === 198 && (b === 18 || b === 19)) || // 198.18.0.0/15  benchmarking
    (a === 198 && b === 51 && c === 100) || // 198.51.100.0/24 documentation
    (a === 203 && b === 0 && c === 113) || // 203.0.113.0/24 documentation
    a >= 224 // 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, 255.255.255.255 broadcast
  );
}

/** Expands a canonical (WHATWG-serialised) IPv6 address into 8 numbers, or null if it is not one. */
function expandIPv6(address: string): number[] | null {
  const halves = address.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

  let groups: string[];
  if (halves.length === 1) {
    groups = head;
  } else {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

function isBlockedIPv6(address: string): boolean {
  const g = expandIPv6(address);
  if (!g) return true; // unparseable: fail closed
  const [g0 = 0, g1 = 0, g2 = 0, , , g5 = 0, g6 = 0, g7 = 0] = g;

  const embeddedV4 = (hi: number, lo: number) => isBlockedIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);

  if (g.slice(0, 6).every((x) => x === 0)) return true; // ::/96 - unspecified (::), loopback (::1), deprecated IPv4-compatible
  if (g.slice(0, 5).every((x) => x === 0) && g5 === 0xffff) return embeddedV4(g6, g7); // ::ffff:a.b.c.d  IPv4-mapped
  if (g0 === 0x64 && g1 === 0xff9b) return g2 === 1 || embeddedV4(g6, g7); // 64:ff9b::/96 NAT64 (and 64:ff9b:1::/48 local use)
  if (g0 === 0x2002) return embeddedV4(g1, g2); // 2002::/16 6to4 - carries an IPv4 address
  if (g0 === 0x2001 && (g1 === 0 || g1 === 0xdb8)) return true; // 2001::/32 Teredo, 2001:db8::/32 documentation
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7  unique local (private)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8  multicast
  return false;
}
