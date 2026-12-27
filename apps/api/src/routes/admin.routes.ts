import express, { Router } from 'express';
import type { createAdminController } from '../controllers/admin.controller';
import { jwtAuth, requireAdmin } from '../middleware/jwtAuth';
import type { AuthService } from '../services/auth.service';
import { asyncHandler as h } from '../utils/asyncHandler';

interface Deps {
  controller: ReturnType<typeof createAdminController>;
  auth: AuthService;
}

/** Control plane: dashboard users and API-key management. Authenticated with JWTs. */
export function adminRoutes({ controller: c, auth }: Deps): Router {
  const router = Router();
  router.use(express.json({ limit: '100kb' }));

  router.post('/auth/signup', h(c.signup));
  router.post('/auth/login', h(c.login));

  const protectedRouter = Router();
  protectedRouter.use(jwtAuth(auth));
  protectedRouter.get('/auth/me', h(c.me));
  protectedRouter.get('/keys', h(c.listKeys));
  protectedRouter.post('/keys', h(c.createKey));
  protectedRouter.get('/keys/:id', h(c.getKey));
  protectedRouter.patch('/keys/:id', h(c.updateKey));
  protectedRouter.post('/keys/:id/revoke', h(c.revokeKey));
  protectedRouter.post('/keys/:id/rotate', h(c.rotateKey));
  protectedRouter.get('/usage', h(c.usage));
  protectedRouter.get('/logs', h(c.logs));
  protectedRouter.get('/pricing', h(c.listPricing));
  protectedRouter.put('/pricing', requireAdmin, h(c.putPricing)); // prices are global: admin only
  // Routing and provider health are gateway-wide, not per user: admin only.
  protectedRouter.get('/routes', requireAdmin, h(c.listRoutes));
  protectedRouter.put('/routes/:alias', requireAdmin, h(c.putRoute));
  protectedRouter.delete('/routes/:alias', requireAdmin, h(c.deleteRoute));
  protectedRouter.get('/providers', requireAdmin, h(c.providers));
  protectedRouter.post('/cache/invalidate', h(c.invalidateCache)); // scope 'mine' for anyone, 'all' admin only (checked inside)
  protectedRouter.get('/cache/stats', requireAdmin, h(c.cacheStats));
  router.use(protectedRouter);
  return router;
}
