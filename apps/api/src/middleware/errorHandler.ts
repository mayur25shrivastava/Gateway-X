import type { ErrorRequestHandler, RequestHandler } from 'express';
import { notFound, toErrorBody, toGatewayError } from '../errors/gateway-error';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(notFound(`Unknown endpoint: ${req.method} ${req.path}`, 'unknown_endpoint'));
};

/** Last-resort handler: every error leaves the gateway as an OpenAI-style error object. */
export const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  const gerr = toGatewayError(err);

  if (gerr.status >= 500) {
    req.log.error({ err: gerr, cause: gerr.cause, code: gerr.code }, 'request failed');
  } else {
    req.log.info({ status: gerr.status, code: gerr.code, type: gerr.type }, 'request rejected');
  }

  if (res.headersSent) {
    // Too late to send a JSON error (streaming is handled in the chat controller); drop the connection.
    res.destroy();
    return;
  }

  for (const [name, value] of Object.entries(gerr.headers)) res.setHeader(name, value);
  res.status(gerr.status).json(toErrorBody(gerr));
};
