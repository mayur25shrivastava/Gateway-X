import type { Request, Response } from 'express';
import type { Logger } from '../observability/logger';

/** name -> probe. A probe resolves if the dependency is healthy and rejects otherwise. */
export type HealthChecks = Record<string, () => Promise<void>>;

const CHECK_TIMEOUT_MS = 2000;

function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      () => {
        clearTimeout(t);
        resolve();
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

export function createHealthController(checks: HealthChecks, logger: Logger) {
  return {
    /** Liveness: the process is up and the event loop is responsive. No dependencies touched. */
    live(_req: Request, res: Response): void {
      res.status(200).json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
    },

    /** Readiness: Mongo and Redis are reachable. 503 if any dependency is down. */
    async ready(req: Request, res: Response): Promise<void> {
      const results: Record<string, { status: 'up' | 'down'; latencyMs: number }> = {};
      await Promise.all(
        Object.entries(checks).map(async ([name, probe]) => {
          const start = Date.now();
          try {
            await withTimeout(probe(), CHECK_TIMEOUT_MS);
            results[name] = { status: 'up', latencyMs: Date.now() - start };
          } catch (err) {
            // Detail goes to the log only; the endpoint is unauthenticated so it stays opaque.
            req.log.warn({ err, dependency: name }, 'health check failed');
            results[name] = { status: 'down', latencyMs: Date.now() - start };
          }
        }),
      );
      const healthy = Object.values(results).every((r) => r.status === 'up');
      void logger;
      res.status(healthy ? 200 : 503).json({
        status: healthy ? 'ok' : 'degraded',
        uptimeSeconds: Math.round(process.uptime()),
        checks: results,
      });
    },
  };
}
