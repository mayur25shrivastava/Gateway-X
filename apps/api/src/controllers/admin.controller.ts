import type { Request, Response } from 'express';
import type { ZodTypeAny, z } from 'zod';
import {
  createApiKeySchema,
  invalidateCacheSchema,
  logsQuerySchema,
  loginSchema,
  putPricingSchema,
  putRouteSchema,
  routeAliasSchema,
  rotateApiKeySchema,
  signupSchema,
  updateApiKeySchema,
  usageQuerySchema,
} from '@gatewayx/shared';
import { forbidden, invalidRequest } from '../errors/gateway-error';
import type { CacheService } from '../services/cache.service';
import type { ApiKeyService } from '../services/apikey.service';
import type { AuthService } from '../services/auth.service';
import type { PricingService } from '../services/pricing.service';
import type { ProxyService } from '../services/proxy.service';
import type { RouteService } from '../services/route.service';
import type { UsageService } from '../services/usage.service';

function parse<S extends ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const issue = r.error.issues[0]!;
  const param = issue.path.length > 0 ? issue.path.join('.') : null;
  throw invalidRequest(param ? `Invalid value for '${param}': ${issue.message}` : issue.message, param, 'invalid_value');
}

const noStore = (res: Response) => res.setHeader('Cache-Control', 'no-store');

export function createAdminController(auth: AuthService, keys: ApiKeyService, usage: UsageService, pricing: PricingService, routes: RouteService, proxy: ProxyService, cache: CacheService) {
  const userId = (req: Request) => req.user!.id;
  const idParam = (req: Request) => String(req.params.id);

  return {
    async signup(req: Request, res: Response) {
      noStore(res);
      res.status(201).json(await auth.signup(parse(signupSchema, req.body)));
    },
    async login(req: Request, res: Response) {
      noStore(res);
      res.status(200).json(await auth.login(parse(loginSchema, req.body)));
    },
    async me(req: Request, res: Response) {
      res.status(200).json(await auth.me(req.user!));
    },

    async listKeys(req: Request, res: Response) {
      res.status(200).json({ data: await keys.list(userId(req)) });
    },
    async getKey(req: Request, res: Response) {
      res.status(200).json(await keys.get(userId(req), idParam(req)));
    },
    async createKey(req: Request, res: Response) {
      noStore(res); // the response contains the one-time secret
      res.status(201).json(await keys.create(userId(req), parse(createApiKeySchema, req.body)));
    },
    async updateKey(req: Request, res: Response) {
      res.status(200).json(await keys.update(userId(req), idParam(req), parse(updateApiKeySchema, req.body)));
    },
    async revokeKey(req: Request, res: Response) {
      res.status(200).json(await keys.revoke(userId(req), idParam(req)));
    },
    async rotateKey(req: Request, res: Response) {
      noStore(res);
      res.status(201).json(await keys.rotate(userId(req), idParam(req), parse(rotateApiKeySchema, req.body)));
    },

    async usage(req: Request, res: Response) {
      res.status(200).json(await usage.summary(userId(req), parse(usageQuerySchema, req.query)));
    },
    async logs(req: Request, res: Response) {
      res.status(200).json(await usage.logs(userId(req), parse(logsQuerySchema, req.query)));
    },
    async listPricing(_req: Request, res: Response) {
      res.status(200).json({ data: await pricing.list() });
    },
    async putPricing(req: Request, res: Response) {
      res.status(201).json(await pricing.add(parse(putPricingSchema, req.body)));
    },

    async listRoutes(_req: Request, res: Response) {
      res.status(200).json({ data: await routes.list() });
    },
    async putRoute(req: Request, res: Response) {
      const alias = parse(routeAliasSchema, req.params.alias);
      const { route, created } = await routes.put(alias, parse(putRouteSchema, req.body));
      res.status(created ? 201 : 200).json(route);
    },
    async deleteRoute(req: Request, res: Response) {
      await routes.remove(parse(routeAliasSchema, req.params.alias));
      res.status(204).end();
    },
    async providers(_req: Request, res: Response) {
      res.status(200).json({ data: proxy.health() });
    },

    /** Drops cached answers: 'mine' = the caller's own, 'all' = everyone's (admin only). O(1), no key scan. */
    async invalidateCache(req: Request, res: Response) {
      const { scope } = parse(invalidateCacheSchema, req.body);
      if (scope === 'all' && req.user!.role !== 'admin') {
        throw forbidden("Invalidating the whole cache (scope 'all') requires the administrator role.", 'admin_required');
      }
      await cache.invalidate(scope, userId(req));
      res.status(200).json({ invalidated: scope });
    },
    async cacheStats(_req: Request, res: Response) {
      res.status(200).json(await cache.stats());
    },
  };
}
