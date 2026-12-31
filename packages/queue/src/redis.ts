/**
 * Redis settings and connections for BullMQ. Each process creates and closes its own connection;
 * nothing here is shared between processes or created at import time.
 *
 * Nothing in this file may log a connection URL, a command or a raw error: a URL can carry a
 * password, and ioredis attaches the arguments of the failed command (including AUTH) to errors.
 */
import { Redis, type RedisOptions } from 'ioredis';

/** The Redis of infra/compose.yaml. An IP address, because it is published on IPv4 only. */
export const DEFAULT_REDIS_URL = 'redis://127.0.0.1:6379';

export interface RedisConfig {
  /** May contain a password: never log it. */
  url: string;
  /** Scheme, host, port and database number only. Safe to log. */
  address: string;
}

/** Thrown for an unusable REDIS_URL. The message never contains the value. */
export class RedisConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedisConfigError';
  }
}

export function loadRedisConfig(env: NodeJS.ProcessEnv = process.env): RedisConfig {
  const url = env.REDIS_URL?.trim() || DEFAULT_REDIS_URL;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    // Not rethrown: Node's error carries the whole input.
    throw new RedisConfigError('REDIS_URL is not a valid URL');
  }
  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new RedisConfigError('REDIS_URL must start with redis:// or rediss://');
  }
  if (!parsed.hostname) {
    throw new RedisConfigError('REDIS_URL has no host name');
  }
  // An unencoded "/" in a password would move part of the password into the host and path.
  if (!/^(\/\d*)?$/.test(parsed.pathname)) {
    throw new RedisConfigError(
      'REDIS_URL may only have a database number after the host (percent-encode special characters in the password)',
    );
  }

  const database = parsed.pathname === '/' ? '' : parsed.pathname;
  return { url, address: `${parsed.protocol}//${parsed.host}${database}` };
}

/** A short description of a Redis error that cannot contain credentials: its code, never its message. */
export function describeRedisError(error: unknown): string {
  const { code, name, message } = (error ?? {}) as { code?: unknown; name?: unknown; message?: unknown };
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return code;
  // An error reply from the server starts with a code: WRONGPASS, NOAUTH, NOPERM, ...
  if (name === 'ReplyError' && typeof message === 'string') {
    const reply = /^[A-Z]+\b/.exec(message)?.[0];
    if (reply) return `Redis replied ${reply}`;
  }
  return typeof name === 'string' && name ? name : 'unknown error';
}

/**
 * - `producer` (the API) adds jobs. A command fails at once if the connection is lost, so that a
 *   request does not sit waiting for Redis to come back. Not covered: if Redis has been unreachable
 *   since the process started, BullMQ's `add()` waits for the first connection. Whoever enqueues
 *   from a request must put a time limit on it.
 * - `consumer` (the worker) takes jobs. BullMQ requires that its commands wait indefinitely.
 */
export type RedisRole = 'producer' | 'consumer';

const ROLE_OPTIONS: Record<RedisRole, RedisOptions> = {
  producer: { maxRetriesPerRequest: 1, enableOfflineQueue: false },
  consumer: { maxRetriesPerRequest: null },
};

export interface RedisConnectionSettings {
  role: RedisRole;
  /** Shown by `CLIENT LIST`, e.g. `pulsewatch-api`. */
  name: string;
  /** Receives one line per change of state (connected, lost, failing), not one per retry. */
  log?: (message: string) => void;
}

/** Errors a connection has already received, so that a queue sharing it does not report them again. */
const seenByConnection = new WeakSet<object>();

export const wasReportedByConnection = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && seenByConnection.has(error);

/**
 * Opens a connection that reconnects by itself. The caller owns it and closes it with
 * {@link closeRedisConnection}.
 */
export function createRedisConnection(
  config: RedisConfig,
  { role, name, log = (message) => console.log(message) }: RedisConnectionSettings,
): Redis {
  const client = new Redis(config.url, { connectionName: name, ...ROLE_OPTIONS[role] });

  let down = false;
  const say = (text: string) => log(`[redis] ${name}: ${text}`);

  client.on('ready', () => {
    down = false;
    say(`connected to ${config.address}`);
  });
  // Without a listener, ioredis prints errors itself.
  client.on('error', (error) => {
    seenByConnection.add(error);
    if (down) return;
    down = true;
    say(`cannot use ${config.address} (${describeRedisError(error)}); retrying`);
  });
  // Emitted only when ioredis is going to reconnect, not when we close on purpose.
  client.on('reconnecting', () => {
    if (down) return;
    down = true;
    say(`connection to ${config.address} lost; retrying`);
  });

  return client;
}

/** Resolves once Redis answers PING; rejects after `timeoutMs`. For startup and connectivity checks. */
export function pingRedis(client: Redis, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let lastError: unknown;
    const onError = (error: unknown) => {
      lastError = error;
    };
    const ping = () => {
      client.ping().then(
        () => done(),
        (error: unknown) => done(error),
      );
    };
    const done = (failure?: unknown) => {
      clearTimeout(timer);
      client.off('error', onError);
      client.off('ready', ping);
      if (failure === undefined) resolve();
      else reject(new Error(`Redis did not answer PING (${describeRedisError(failure)})`));
    };
    const timer = setTimeout(
      () => done(lastError ?? { name: `no answer within ${timeoutMs} ms` }),
      timeoutMs,
    );

    client.on('error', onError);
    if (client.status === 'ready') ping();
    else client.once('ready', ping);
  });
}

/** Says goodbye if Redis is reachable; otherwise just stops reconnecting. Never hangs. */
export async function closeRedisConnection(client: Redis, timeoutMs = 2000): Promise<void> {
  if (client.status === 'end') return;
  if (client.status !== 'ready') {
    client.disconnect();
    return;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      client.quit(),
      new Promise((_, reject) => {
        timer = setTimeout(reject, timeoutMs);
      }),
    ]);
  } catch {
    client.disconnect();
  } finally {
    clearTimeout(timer);
  }
}
