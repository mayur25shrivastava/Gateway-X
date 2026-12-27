import type { Request, Response } from 'express';
import type { ProxyService } from '../services/proxy.service';

export function createModelsController(proxy: ProxyService) {
  return {
    /** GET /v1/models */
    async list(_req: Request, res: Response): Promise<void> {
      res.status(200).json(await proxy.listModels(_req.apiKey?.allowedModels));
    },
  };
}
