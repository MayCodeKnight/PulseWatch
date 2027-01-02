import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.js';
import type { AppConfig, JwtConfig, RateLimitConfig } from '../src/config/env.js';
import { createPasswordHasher, type PasswordHasher } from '../src/modules/auth/password.js';
import {
  DuplicateEmailError,
  type PublicUser,
  type UserStore,
  type UserWithCredentials,
} from '../src/modules/auth/user.store.js';
import type { MetricsStore } from '../src/modules/metrics/metrics.store.js';
import type { Monitor, MonitorStore } from '../src/modules/monitors/monitor.store.js';

/** Same algorithm (Argon2id) as production, but cheap enough for a fast test suite. */
export const TEST_ARGON2 = { memoryCost: 1024, timeCost: 1, parallelism: 1 } as const;

export const PASSWORD = 'correct horse battery staple';

/**
 * Limits high enough that tests which register/log in many times never trip the limiter by
 * accident. The rate-limit tests pass their own small limits; the production defaults are
 * checked in config.test.ts.
 */
const GENEROUS_RATE_LIMITS: RateLimitConfig = {
  login: { windowMs: 60_000, max: 10_000 },
  register: { windowMs: 60_000, max: 10_000 },
};

export function createTestConfig(
  jwt: Partial<JwtConfig> = {},
  rateLimit: Partial<RateLimitConfig> = {},
): AppConfig {
  return {
    jwt: {
      // A fresh random secret per run; it is never printed or written anywhere.
      secret: randomBytes(48).toString('base64url'),
      issuer: 'test-issuer',
      audience: 'test-audience',
      expiresInSeconds: 3600,
      ...jwt,
    },
    rateLimit: { ...GENEROUS_RATE_LIMITS, ...rateLimit },
  };
}

/** A UserStore backed by a Map, with the same unique-email rule as the database. */
export function createInMemoryUserStore() {
  const users = new Map<string, UserWithCredentials>();

  const toPublic = (user: UserWithCredentials): PublicUser => ({
    id: user.id,
    name: user.name,
    email: user.email,
    createdAt: user.createdAt,
  });

  const store: UserStore = {
    async create(input) {
      for (const existing of users.values()) {
        if (existing.email === input.email) throw new DuplicateEmailError();
      }
      const record: UserWithCredentials = { id: randomUUID(), createdAt: new Date(), ...input };
      users.set(record.id, record);
      return toPublic(record);
    },
    async findByEmail(email) {
      for (const user of users.values()) if (user.email === email) return { ...user };
      return null;
    },
    async findById(id) {
      const user = users.get(id);
      return user ? toPublic(user) : null;
    },
  };

  return { store, users };
}

/** A stored monitor: the public fields plus the owner. */
export type MonitorRecord = Monitor & { userId: string };

/**
 * A MonitorStore backed by a Map. It mirrors what the database does: filters every operation by
 * owner, sorts by (createdAt DESC, id DESC), applies the column defaults (300 s / 10 000 ms /
 * 200 / active), and returns a copy of the row INCLUDING `userId` - the worst case for a store
 * that leaks, so the tests prove the service never passes it on.
 * `now` lets a test give several monitors the very same createdAt (to exercise the id tie-break).
 */
export function createInMemoryMonitorStore(options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());
  const rows = new Map<string, MonitorRecord>();

  const store: MonitorStore = {
    async create(ownerId, data) {
      const timestamp = now();
      const record: MonitorRecord = {
        id: randomUUID(),
        userId: ownerId,
        name: data.name,
        url: data.url,
        intervalSeconds: data.intervalSeconds ?? 300,
        timeoutMs: data.timeoutMs ?? 10_000,
        expectedStatus: data.expectedStatus ?? 200,
        isActive: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      rows.set(record.id, record);
      return { ...record };
    },
    async list(ownerId, { limit, after }) {
      return [...rows.values()]
        .filter((row) => row.userId === ownerId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
        .filter(
          (row) =>
            !after ||
            row.createdAt.getTime() < after.createdAt.getTime() ||
            (row.createdAt.getTime() === after.createdAt.getTime() && row.id < after.id),
        )
        .slice(0, limit)
        .map((row) => ({ ...row }));
    },
    async findById(ownerId, id) {
      const row = rows.get(id);
      return row && row.userId === ownerId ? { ...row } : null;
    },
    async update(ownerId, id, patch) {
      const row = rows.get(id);
      if (!row || row.userId !== ownerId) return null;
      for (const [key, value] of Object.entries(patch)) {
        if (value !== undefined && key in { name: 1, url: 1, intervalSeconds: 1, timeoutMs: 1, expectedStatus: 1, isActive: 1 }) {
          (row as unknown as Record<string, unknown>)[key] = value;
        }
      }
      row.updatedAt = now();
      return { ...row };
    },
    async remove(ownerId, id) {
      const row = rows.get(id);
      if (!row || row.userId !== ownerId) return false;
      rows.delete(id);
      return true;
    },
  };

  return { store, rows };
}

/** A MetricsStore for a history with no checks in it. */
export const emptyMetricsStore: MetricsStore = {
  async read(_ownerId, { assessment }) {
    return {
      aggregates: {
        total: 0,
        successful: 0,
        failed: 0,
        latency: { sampleCount: 0, average: null, min: null, max: null, p50: null, p95: null, p99: null },
      },
      latestCheckAt: null,
      spacing: assessment && { observed: 0, gapCount: 0, longestSeconds: 0 },
    };
  },
};

export interface ApiResponse {
  status: number;
  headers: Headers;
  /** Raw response text - used to prove that secrets never appear anywhere in a response. */
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export interface TestServer {
  /** e.g. `http://127.0.0.1:53124` - for tests that need to make requests from a specific client address. */
  baseUrl: string;
  config: AppConfig;
  users: Map<string, UserWithCredentials>;
  store: UserStore;
  monitorStore: MonitorStore;
  get(path: string, headers?: Record<string, string>): Promise<ApiResponse>;
  postJson(path: string, body: unknown, headers?: Record<string, string>): Promise<ApiResponse>;
  patchJson(path: string, body: unknown, headers?: Record<string, string>): Promise<ApiResponse>;
  delete(path: string, headers?: Record<string, string>): Promise<ApiResponse>;
  /** The monitors held by the in-memory store (only meaningful when no custom store was supplied). */
  monitorRows: Map<string, MonitorRecord>;
  /** Sends `rawBody` exactly as given (for malformed-JSON and wrong-content-type tests). */
  postRaw(path: string, rawBody: string, contentType: string, headers?: Record<string, string>): Promise<ApiResponse>;
  register(overrides?: Record<string, unknown>): Promise<ApiResponse>;
  /** Registers (if needed) and logs in; returns the access token and user id. */
  loginAs(email?: string): Promise<{ token: string; userId: string }>;
  close(): Promise<void>;
}

export interface TestServerOptions {
  config?: AppConfig;
  store?: UserStore;
  monitors?: MonitorStore;
  metrics?: MetricsStore;
  /** The clock of the metrics windows. */
  now?: () => Date;
  /** Clock for the in-memory monitor store (ignored when `monitors` is supplied). */
  monitorClock?: () => Date;
  passwordHasher?: PasswordHasher;
  checkDatabase?: () => Promise<void>;
}

export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const config = options.config ?? createTestConfig();
  const memory = createInMemoryUserStore();
  const store = options.store ?? memory.store;
  const memoryMonitors = createInMemoryMonitorStore({ now: options.monitorClock });
  const monitorStore = options.monitors ?? memoryMonitors.store;

  const app = createApp({
    config,
    users: store,
    monitors: monitorStore,
    metrics: options.metrics ?? emptyMetricsStore,
    now: options.now,
    checkDatabase: options.checkDatabase ?? (async () => undefined),
    passwordHasher: options.passwordHasher ?? createPasswordHasher(TEST_ARGON2),
  });

  const server: Server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function send(path: string, init: RequestInit): Promise<ApiResponse> {
    const response = await fetch(baseUrl + path, init);
    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, headers: response.headers, text, body };
  }

  const api: TestServer = {
    baseUrl,
    config,
    users: memory.users,
    store,
    monitorStore,
    monitorRows: memoryMonitors.rows,
    get: (path, headers = {}) => send(path, { method: 'GET', headers }),
    postJson: (path, body, headers = {}) =>
      send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    patchJson: (path, body, headers = {}) =>
      send(path, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    delete: (path, headers = {}) => send(path, { method: 'DELETE', headers }),
    postRaw: (path, rawBody, contentType, headers = {}) =>
      send(path, { method: 'POST', headers: { 'content-type': contentType, ...headers }, body: rawBody }),
    register: (overrides = {}) =>
      api.postJson('/api/auth/register', {
        name: 'Alice Example',
        email: 'alice@example.com',
        password: PASSWORD,
        ...overrides,
      }),
    async loginAs(email = 'alice@example.com') {
      const registered = await api.register({ email });
      if (registered.status !== 201 && registered.status !== 409) {
        throw new Error(`test setup: registration failed with ${registered.status}`);
      }
      const login = await api.postJson('/api/auth/login', { email, password: PASSWORD });
      return { token: login.body.accessToken as string, userId: login.body.user.id as string };
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections(); // do not wait for fetch's keep-alive sockets
      }),
  };

  return api;
}

/** Runs `fn` while recording everything written through console.*; restores console afterwards. */
export async function captureConsole<T>(fn: () => Promise<T>): Promise<{ result: T; output: string }> {
  const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const original = Object.fromEntries(methods.map((m) => [m, console[m]]));
  const lines: string[] = [];
  for (const method of methods) {
    console[method] = (...args: unknown[]) => {
      lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a, errorReplacer))).join(' '));
    };
  }
  try {
    const result = await fn();
    return { result, output: lines.join('\n') };
  } finally {
    for (const method of methods) console[method] = original[method] as (typeof console)[typeof method];
  }
}

function errorReplacer(_key: string, value: unknown) {
  return value instanceof Error ? { name: value.name, message: value.message, stack: value.stack } : value;
}
