import type { RequestHandler } from 'express';
import { authenticationError } from '../errors/gateway-error';
import type { ApiKeyService } from '../services/apikey.service';
import { asyncHandler } from '../utils/asyncHandler';

/** Gateway (data plane) authentication: `Authorization: Bearer gx-...`. */
export function apiKeyAuth(keys: ApiKeyService): RequestHandler {
  return asyncHandler(async (req, _res, next) => {
    const match = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '');
    if (!match) throw authenticationError('Missing API key. Send "Authorization: Bearer <key>".', 'missing_api_key');

    try {
      req.apiKey = await keys.authenticate(match[1]!);
    } catch (err) {
      // Log the precise reason (revoked / expired / unknown) but never the key itself.
      req.log.info({ event: 'auth_failed', code: (err as { code?: string }).code }, 'gateway authentication failed');
      throw err;
    }
    req.log = req.log.child({ keyId: req.apiKey.id });
    next();
  });
}
