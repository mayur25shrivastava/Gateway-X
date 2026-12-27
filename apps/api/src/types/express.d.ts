import type { Logger } from 'pino';
import type { ApiKeyRecord, UserRecord } from '../repositories/types';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Correlation id (client-supplied X-Request-Id if valid, otherwise generated). */
      id: string;
      /** Logger pre-bound with { requestId } (and keyId once a gateway client is authenticated). */
      log: Logger;
      /** Set by apiKeyAuth on /v1/*. */
      apiKey?: ApiKeyRecord;
      /** Set by jwtAuth on /admin/* (except signup/login). */
      user?: UserRecord;
    }
  }
}

export {};
