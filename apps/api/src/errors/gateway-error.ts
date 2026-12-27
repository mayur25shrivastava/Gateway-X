import type { OpenAIErrorBody } from '@gatewayx/shared';

export type ErrorType =
  | 'invalid_request_error'
  | 'authentication_error'
  | 'permission_error'
  | 'not_found_error'
  | 'rate_limit_error'
  | 'insufficient_quota'
  | 'api_error'
  | 'provider_unavailable';

export interface GatewayErrorOptions {
  code?: string | null;
  param?: string | null;
  /** Worth retrying the same provider (and, if that keeps failing, the next target in the chain). */
  retryable?: boolean;
  /** This target cannot serve the request (unsupported feature, unknown model, bad gateway credentials):
   *  do not retry it, but the next target in a fallback chain may well succeed. */
  fallback?: boolean;
  /** Extra response headers (e.g. Retry-After). */
  headers?: Record<string, string>;
  cause?: unknown;
}

/**
 * The single error type that crosses layer boundaries. Anything else that is thrown is treated
 * as an unexpected bug and converted to an opaque 500 (see `toGatewayError`).
 */
export class GatewayError extends Error {
  readonly status: number;
  readonly type: ErrorType;
  readonly code: string | null;
  readonly param: string | null;
  readonly retryable: boolean;
  readonly fallback: boolean;
  /** Upstream attempts made (across the whole fallback chain) before giving up. Set by the router. */
  attempts?: number;
  readonly headers: Record<string, string>;

  constructor(status: number, type: ErrorType, message: string, opts: GatewayErrorOptions = {}) {
    super(message, { cause: opts.cause });
    this.name = 'GatewayError';
    this.status = status;
    this.type = type;
    this.code = opts.code ?? null;
    this.param = opts.param ?? null;
    this.retryable = opts.retryable ?? false;
    this.fallback = opts.fallback ?? false;
    this.headers = opts.headers ?? {};
  }
}

export const invalidRequest = (message: string, param?: string | null, code?: string | null) =>
  new GatewayError(400, 'invalid_request_error', message, { param, code });

export const authenticationError = (message: string, code = 'invalid_api_key') =>
  new GatewayError(401, 'authentication_error', message, { code });

export const rateLimited = (message: string, code: string, retryAfterMs: number) =>
  new GatewayError(429, 'rate_limit_error', message, {
    code,
    headers: { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) },
  });

export const budgetExceeded = (message: string) =>
  new GatewayError(429, 'insufficient_quota', message, { code: 'budget_exceeded' });

export const forbidden = (message: string, code: string) =>
  new GatewayError(403, 'permission_error', message, { code });

export const notFound = (message: string, code = 'not_found') =>
  new GatewayError(404, 'not_found_error', message, { code });

export const conflict = (message: string, code: string) =>
  new GatewayError(409, 'invalid_request_error', message, { code });

export function toErrorBody(err: GatewayError): OpenAIErrorBody {
  return { error: { message: err.message, type: err.type, param: err.param, code: err.code } };
}

interface BodyParserLikeError {
  type?: unknown;
  status?: unknown;
}

/**
 * Normalise anything thrown into a GatewayError. Known framework errors (body-parser) are mapped
 * to client errors; everything else becomes an opaque 500 so internals never leak to clients.
 */
export function toGatewayError(err: unknown): GatewayError {
  if (err instanceof GatewayError) return err;

  if (typeof err === 'object' && err !== null) {
    const e = err as BodyParserLikeError;
    switch (e.type) {
      case 'entity.parse.failed':
        return new GatewayError(400, 'invalid_request_error', 'Request body is not valid JSON', {
          code: 'invalid_json',
          cause: err,
        });
      case 'entity.too.large':
        return new GatewayError(413, 'invalid_request_error', 'Request body is too large', {
          code: 'request_too_large',
          cause: err,
        });
      case 'encoding.unsupported':
      case 'charset.unsupported':
        return new GatewayError(415, 'invalid_request_error', 'Unsupported request encoding', {
          code: 'unsupported_encoding',
          cause: err,
        });
      case 'request.aborted':
        return new GatewayError(400, 'invalid_request_error', 'Request was aborted', {
          code: 'request_aborted',
          cause: err,
        });
    }
  }

  return new GatewayError(500, 'api_error', 'The gateway encountered an internal error', {
    code: 'internal_error',
    cause: err,
  });
}
