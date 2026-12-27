import express, { Router } from 'express';
import type { Config } from '../config/env';
import type { createChatController } from '../controllers/chat.controller';
import type { createModelsController } from '../controllers/models.controller';
import { apiKeyAuth } from '../middleware/apiKeyAuth';
import type { ApiKeyService } from '../services/apikey.service';
import { asyncHandler } from '../utils/asyncHandler';

interface Deps {
  config: Config;
  apiKeys: ApiKeyService;
  chat: ReturnType<typeof createChatController>;
  models: ReturnType<typeof createModelsController>;
}

/** Data plane: the OpenAI-compatible surface that client apps / SDKs talk to. */
export function gatewayRoutes({ config, apiKeys, chat, models }: Deps): Router {
  const router = Router();

  // Auth first, body parsing second: unauthenticated callers never make us parse their payload.
  router.use(apiKeyAuth(apiKeys));
  router.use(express.json({ limit: config.maxBodyBytes }));

  router.post('/chat/completions', asyncHandler(chat.create));
  router.get('/models', asyncHandler(models.list));
  return router;
}
