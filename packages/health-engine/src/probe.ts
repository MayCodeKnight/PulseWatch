import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import { rootCertificates } from 'node:tls';
import ipaddr from 'ipaddr.js';
import type { Destination } from './destination.js';
import { CheckFailure } from './errors.js';
import type { ResolvedAddress } from './resolver.js';

/** What the check is busy with. Only used to say where a timeout happened. */
export type Phase = 'resolve' | 'connect' | 'tls' | 'response';

export interface ProbeOptions {
  readonly destination: Destination;
  /** Already validated. The connection can only go to one of these. */
  readonly addresses: readonly ResolvedAddress[];
  readonly signal: AbortSignal;
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly extraCaCertificates: readonly string[];
  readonly monotonic: () => number;
  readonly onPhase: (phase: Phase) => void;
}

export interface ProbeResponse {
  readonly statusCode: number;
  /** Monotonic timestamp of the moment the response headers were complete. */
  readonly receivedAt: number;
}

/** The complete set of headers we send, besides `Host`. Nothing in it comes from a user. */
const REQUEST_HEADERS = {
  'User-Agent': 'PulseWatch/1.0 (health check)',
  Accept: '*/*',
  'Accept-Encoding': 'identity', // no compression, so there is nothing to decompress
  Connection: 'close',
} as const;

const MAX_HEADER_BYTES = 16 * 1024;

/** The body is thrown away anyway, so never wait long for it (think of an endless event stream). */
const MAX_BODY_WAIT_MS = 1_000;

/** How long to try one address of a host before moving on to its next one. */
const MAX_ATTEMPT_MS = 1_000;

/**
 * Third gate: one GET request over a connection that is pinned to the validated addresses.
 *
 * Why pinning is needed: a normal request takes a host name and resolves it by itself. If we
 * validated the name first and then made a normal request, the name would be resolved TWICE, and
 * an attacker's DNS server can answer "public" the first time and "127.0.0.1" the second time
 * (DNS rebinding). Here the name is never resolved again - see `pinnedLookup`.
 *
 * Settles exactly once, and always destroys the request, its socket and the agent before it does.
 */
export function probe(options: ProbeOptions): Promise<ProbeResponse> {
  const { destination, addresses, signal, onPhase } = options;

  return new Promise((resolve, reject) => {
    signal.throwIfAborted();

    const agent = createAgent(options);
    const requestOptions = {
      agent,
      method: 'GET',
      host: destination.hostname, // becomes the Host header; the address comes from the agent
      port: destination.port,
      path: destination.path,
      headers: REQUEST_HEADERS,
      maxHeaderSize: MAX_HEADER_BYTES,
    };
    const request = destination.secure ? https.request(requestOptions) : http.request(requestOptions);

    let response: ProbeResponse | undefined;
    let bodyTimer: NodeJS.Timeout | undefined;
    let finished = false;

    // The only way out. Once the headers have arrived the outcome is decided, so whatever happens
    // to the body afterwards (too long, cut off, too slow) ends the check but does not change it.
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(bodyTimer);
      signal.removeEventListener('abort', onAbort);
      request.destroy();
      agent.destroy();
      if (response) resolve(response);
      else reject(error);
    };
    const onAbort = () => finish(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });

    // The error listeners stay attached on purpose: destroying a socket can produce a late error,
    // and an 'error' event without a listener would crash the process.
    request.on('error', finish);
    request.on('close', () =>
      finish(new CheckFailure('CONNECTION_RESET', 'The server closed the connection before sending a response')),
    );

    request.on('socket', (socket) => {
      socket.once('connect', () => {
        // Should be impossible; checked because it is cheap and the consequence would be severe.
        // This listener runs before Node writes the request, so nothing has been sent yet.
        if (!isPinned(socket.remoteAddress, addresses)) {
          finish(new CheckFailure('BLOCKED_DESTINATION', 'The destination is not a public internet address'));
          return;
        }
        onPhase(destination.secure ? 'tls' : 'response');
      });
      socket.once('secureConnect', () => onPhase('response'));
    });

    // Redirects need no code: `http.request` never follows them. A 302 is just a status code, and
    // its Location header is not even read.
    request.on('response', (message) => {
      response = { statusCode: message.statusCode ?? 0, receivedAt: options.monotonic() };

      // Read a small body to its end, so that the server sees a normal request instead of a client
      // that hung up - but count and discard it, and stop at the limit. Nothing is ever buffered.
      let received = 0;
      message.on('data', (chunk: Buffer) => {
        received += chunk.length;
        if (received > options.maxBodyBytes) finish();
      });
      message.on('end', () => finish());
      message.on('error', finish);
      bodyTimer = setTimeout(finish, MAX_BODY_WAIT_MS);
    });

    request.end();
  });
}

/**
 * A new agent for every check, for three reasons: the pinned addresses belong to this check only;
 * nothing is shared between concurrent checks; and Node skips the certificate's host name check
 * when a TLS session is resumed, so sessions must not be cached.
 *
 * A custom agent also never uses HTTP_PROXY / HTTPS_PROXY. A proxy would resolve the name itself
 * and undo the validation.
 */
function createAgent(options: ProbeOptions): http.Agent {
  const { destination, addresses } = options;
  const connection = {
    keepAlive: false,
    lookup: pinnedLookup(addresses),
    // With several addresses, try the next one when one does not answer. Node's default of 250 ms
    // per attempt would give up on servers that are merely far away.
    autoSelectFamily: true,
    autoSelectFamilyAttemptTimeout: Math.min(MAX_ATTEMPT_MS, Math.ceil(options.timeoutMs / addresses.length)),
  };
  if (!destination.secure) return new http.Agent(connection);

  return new https.Agent({
    ...connection,
    // Stated explicitly so that NODE_TLS_REJECT_UNAUTHORIZED=0 cannot switch verification off.
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    // We connect to an IP address, but SNI and the certificate check must use the original name.
    ...(!destination.isAddress && { servername: destination.hostname }),
    ...(options.extraCaCertificates.length > 0 && { ca: [...rootCertificates, ...options.extraCaCertificates] }),
  });
}

/**
 * Replaces DNS for one connection: whatever name is asked for, the answer is the validated list.
 * Node calls this instead of `dns.lookup`, so there is no second resolution to attack.
 */
export function pinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return (_hostname, options, callback) => {
    const answers = addresses.map(({ address, family }) => ({ address, family }));
    if (options.all) callback(null, answers);
    else callback(null, answers[0]!.address, answers[0]!.family);
  };
}

/** Is the address we are really connected to one of the validated ones? */
export function isPinned(remoteAddress: string | undefined, addresses: readonly ResolvedAddress[]): boolean {
  if (remoteAddress === undefined) return false;
  const actual = ipaddr.parse(remoteAddress).toString(); // same spelling for the same IPv6 address
  return addresses.some(({ address }) => ipaddr.parse(address).toString() === actual);
}
