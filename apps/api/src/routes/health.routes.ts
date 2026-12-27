import { Router } from 'express';
import type { createHealthController } from '../controllers/health.controller';
import { asyncHandler } from '../utils/asyncHandler';

export function healthRoutes(controller: ReturnType<typeof createHealthController>): Router {
  const router = Router();
  router.get('/health/live', controller.live);
  router.get('/health', asyncHandler(controller.ready));
  return router;
}
