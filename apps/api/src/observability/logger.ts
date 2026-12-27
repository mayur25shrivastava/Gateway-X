import pino, { type DestinationStream, type Logger } from 'pino';

/**
 * Anything that could carry a credential is redacted at the logger level as a safety net.
 * (The request logger never logs headers or bodies in the first place; this protects against
 * a future `log.info({ req })` slipping through.)
 */
export const REDACT_PATHS = [
  'authorization',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'apiKey',
  'password',
  'token',
  '*.apiKey',
  '*.*.apiKey',
  '*.authorization',
  '*.password',
  '*.token',
  'OPENAI_API_KEY',
  'JWT_SECRET',
  '*.OPENAI_API_KEY',
  '*.JWT_SECRET',
  'jwtSecret',
  '*.jwtSecret',
  'passwordHash',
  '*.passwordHash',
  'keyHash',
  '*.keyHash',
  'key',
  '*.key',
];

export function createLogger(opts: { level: string }, destination?: DestinationStream): Logger {
  return pino(
    {
      level: opts.level,
      base: { service: 'gatewayx-api' },
      redact: { paths: REDACT_PATHS, censor: '[Redacted]' },
      timestamp: pino.stdTimeFunctions.isoTime,
      serializers: { err: pino.stdSerializers.err },
    },
    destination,
  );
}

export type { Logger };
