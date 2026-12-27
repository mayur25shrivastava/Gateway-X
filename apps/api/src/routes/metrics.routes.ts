import { timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import type { MetricsService } from '../observability/metrics';
import { asyncHandler as h } from '../utils/asyncHandler';

const safeEqual = (a: string, b: string): boolean => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * GET /metrics in the Prometheus text format. If METRICS_TOKEN is set a matching bearer token is required;
 * if not, the endpoint is open (fine on a private network, NOT on the public internet: it reveals traffic volumes).
 */
export function metricsRoutes(metrics: MetricsService, token?: string): Router {
  const router = Router();
  router.get(
    '/metrics',
    h(async (req, res) => {
      if (token) {
        const m = /^Bearer (.+)$/.exec(req.header('authorization') ?? '');
        if (!m || !safeEqual(m[1]!, token)) {
          res.setHeader('WWW-Authenticate', 'Bearer');
          res.status(401).json({ error: { message: 'Invalid or missing metrics token.', type: 'authentication_error', param: null, code: 'invalid_metrics_token' } });
          return;
        }
      }
      const { contentType, body } = await metrics.render();
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).send(body);
    }),
  );
  return router;
}
