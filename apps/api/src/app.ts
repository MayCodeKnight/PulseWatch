import express, { type Express } from 'express';
import helmet from 'helmet';
import type { AppConfig } from './config/env.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { createRequireAuth } from './modules/auth/auth.middleware.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import { createAuthService } from './modules/auth/auth.service.js';
import { createTokenService } from './modules/auth/jwt.js';
import { createPasswordHasher, type PasswordHasher } from './modules/auth/password.js';
import type { UserStore } from './modules/auth/user.store.js';
import { createMetricsService } from './modules/metrics/metrics.service.js';
import type { MetricsStore } from './modules/metrics/metrics.store.js';
import { createMonitorRouter } from './modules/monitors/monitor.routes.js';
import { createMonitorService } from './modules/monitors/monitor.service.js';
import type { MonitorStore } from './modules/monitors/monitor.store.js';

/**
 * Everything the app needs from the outside world. `index.ts` supplies the real
 * implementations (Prisma, environment config); the tests supply in-memory ones.
 * Building the app never opens a port or a database connection by itself.
 */
export interface AppDependencies {
  config: AppConfig;
  users: UserStore;
  monitors: MonitorStore;
  /** Aggregated check history. Backs GET /api/monitors/:id/metrics. */
  metrics: MetricsStore;
  /** Resolves if the database answers, rejects otherwise. Backs GET /health/db. */
  checkDatabase: () => Promise<void>;
  /** Optional override (the tests use cheaper Argon2 settings). Defaults to production settings. */
  passwordHasher?: PasswordHasher;
  /** Optional override of the clock behind the metrics windows (tests). */
  now?: () => Date;
}

export function createApp({
  config,
  users,
  monitors,
  metrics,
  checkDatabase,
  passwordHasher,
  now,
}: AppDependencies): Express {
  const app = express();

  app.use(helmet());
  // Small limit: the largest legitimate request here is a login/registration form.
  app.use(express.json({ limit: '16kb' }));

  // API process health
  app.get('/health', (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'pulsewatch-api',
      timestamp: new Date().toISOString(),
    });
  });

  // Database connectivity health
  app.get('/health/db', async (_req, res) => {
    try {
      await checkDatabase();

      res.status(200).json({
        status: 'ok',
        database: 'connected',
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      console.error('Database health check failed:', error);

      res.status(503).json({
        status: 'error',
        database: 'disconnected',
      });
    }
  });

  // Authentication: wire the pieces together (dependency injection by hand).
  const tokens = createTokenService(config.jwt);
  const authService = createAuthService({
    users,
    passwords: passwordHasher ?? createPasswordHasher(),
    tokens,
  });
  const requireAuth = createRequireAuth(tokens); // shared by every protected router
  // Separate limiters = separate counters: hammering /login never uses up /register's budget.
  // GET /api/auth/me and the health endpoints are intentionally not rate limited.
  app.use(
    '/api/auth',
    createAuthRouter({
      authService,
      requireAuth,
      loginRateLimit: createRateLimiter(config.rateLimit.login, 'Too many login attempts. Please try again later.'),
      registerRateLimit: createRateLimiter(
        config.rateLimit.register,
        'Too many registration attempts. Please try again later.',
      ),
    }),
  );

  // Monitor management: every route in this router requires authentication.
  const monitorService = createMonitorService({ monitors });
  const metricsService = createMetricsService({ monitors: monitorService, metrics, now });
  app.use('/api/monitors', createMonitorRouter({ monitorService, metricsService, requireAuth }));

  // Must come last: unknown routes, then the single place where errors become responses.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
