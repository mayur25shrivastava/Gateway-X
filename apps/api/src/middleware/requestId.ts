import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Logger } from '../observability/logger';

// Accept a caller-supplied id only if it is a sane token: prevents log injection / header abuse.
const VALID_ID = /^[A-Za-z0-9._-]{8,128}$/;

/** Assigns every request an id, echoes it as X-Request-Id and binds a child logger to it. */
export function requestId(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header('x-request-id');
    req.id = incoming && VALID_ID.test(incoming) ? incoming : randomUUID();
    res.setHeader('X-Request-Id', req.id);
    req.log = logger.child({ requestId: req.id });
    next();
  };
}
