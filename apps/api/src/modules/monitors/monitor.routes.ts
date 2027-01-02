import { Router, type RequestHandler } from 'express';
import { noStore } from '../../middleware/no-store.js';
import { getAuth } from '../auth/auth.middleware.js';
import { metricsQuerySchema } from '../metrics/metrics.schemas.js';
import type { MetricsService } from '../metrics/metrics.service.js';
import { createMonitorSchema, listMonitorsQuerySchema, updateMonitorSchema } from './monitor.schemas.js';
import type { MonitorService } from './monitor.service.js';

export interface MonitorRouterDeps {
  monitorService: MonitorService;
  metricsService: MetricsService;
  requireAuth: RequestHandler;
}

/**
 * HTTP layer only: authenticate, validate, call the service, shape the response.
 * Errors are simply thrown and handled by the central error handler.
 *
 * The owner of every operation is `getAuth(req).userId` - the id from the verified token.
 * Nothing the client sends (body, query string, URL, headers) is ever used as the owner.
 */
export function createMonitorRouter({ monitorService, metricsService, requireAuth }: MonitorRouterDeps): Router {
  const router = Router();

  router.use(noStore);
  // Router-level, before every route below: a route added later cannot forget authentication.
  router.use(requireAuth);

  // POST /api/monitors
  router.post('/', async (req, res) => {
    const input = createMonitorSchema.parse(req.body);
    const monitor = await monitorService.create(getAuth(req).userId, input);
    res.status(201).json({ monitor });
  });

  // GET /api/monitors?limit=20&cursor=...
  router.get('/', async (req, res) => {
    const query = listMonitorsQuerySchema.parse(req.query);
    res.status(200).json(await monitorService.list(getAuth(req).userId, query));
  });

  // GET /api/monitors/:id
  router.get('/:id', async (req, res) => {
    const monitor = await monitorService.get(getAuth(req).userId, req.params.id);
    res.status(200).json({ monitor });
  });

  // GET /api/monitors/:id/metrics?period=24h|7d|30d
  router.get('/:id/metrics', async (req, res) => {
    const { period } = metricsQuerySchema.parse(req.query);
    res.status(200).json({ metrics: await metricsService.forMonitor(getAuth(req).userId, req.params.id, period) });
  });

  // PATCH /api/monitors/:id   (partial update; `isActive` pauses / resumes the monitor)
  router.patch('/:id', async (req, res) => {
    const patch = updateMonitorSchema.parse(req.body);
    const monitor = await monitorService.update(getAuth(req).userId, req.params.id, patch);
    res.status(200).json({ monitor });
  });

  // DELETE /api/monitors/:id
  router.delete('/:id', async (req, res) => {
    await monitorService.remove(getAuth(req).userId, req.params.id);
    res.status(204).end();
  });

  return router;
}
