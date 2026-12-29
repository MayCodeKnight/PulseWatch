import { Router, type RequestHandler } from 'express';
import { getAuth } from './auth.middleware.js';
import { loginSchema, registerSchema } from './auth.schemas.js';
import type { AuthService } from './auth.service.js';

export interface AuthRouterDeps {
  authService: AuthService;
  requireAuth: RequestHandler;
  /** Throttles POST /register. Runs before validation, so rejected floods never reach Argon2 or the database. */
  registerRateLimit: RequestHandler;
  /** Throttles POST /login. Same placement: guards the expensive password verification. */
  loginRateLimit: RequestHandler;
}

// Responses here contain tokens and personal data: tell browsers and proxies not to store them.
const noStore: RequestHandler = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};

/**
 * HTTP layer only: parse + validate the request, call the service, shape the
 * response. No business logic lives here. Errors are simply thrown and handled
 * by the central error handler.
 */
export function createAuthRouter({
  authService,
  requireAuth,
  registerRateLimit,
  loginRateLimit,
}: AuthRouterDeps): Router {
  const router = Router();
  // First, so that error responses (including 429) are never cached either.
  router.use(noStore);

  // POST /api/auth/register
  router.post('/register', registerRateLimit, async (req, res) => {
    const input = registerSchema.parse(req.body);
    const user = await authService.register(input);
    res.status(201).json({ user });
  });

  // POST /api/auth/login
  router.post('/login', loginRateLimit, async (req, res) => {
    const input = loginSchema.parse(req.body);
    const result = await authService.login(input);
    res.status(200).json(result);
  });

  // GET /api/auth/me   (requires a valid Bearer token)
  router.get('/me', requireAuth, async (req, res) => {
    // The id comes from the verified token (set by requireAuth) - never from the request body.
    const { userId } = getAuth(req);
    const user = await authService.getProfile(userId);
    res.status(200).json({ user });
  });

  return router;
}
