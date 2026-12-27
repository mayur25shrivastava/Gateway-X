import type { RequestHandler } from 'express';

/**
 * One structured log line per request, written when the response closes.
 * Deliberately logs only method, path (no query string), status and timing: never headers or bodies.
 */
export const requestLogger: RequestHandler = (req, res, next) => {
  const start = process.hrtime.bigint();
  res.on('close', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    req.log.info(
      {
        method: req.method,
        // originalUrl, because req.path is relative to the router mount point; the query string is
        // stripped since it can carry secrets.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        durationMs: Math.round(durationMs * 10) / 10,
        aborted: !res.writableFinished,
      },
      'request completed',
    );
  });
  next();
};
