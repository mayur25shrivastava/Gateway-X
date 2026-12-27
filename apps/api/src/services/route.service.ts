import type { PutRouteInput, RouteDto } from '@gatewayx/shared';
import { invalidRequest, notFound } from '../errors/gateway-error';
import type { RouteRecord, RouteRepository } from '../repositories/route-types';

const toDto = (r: RouteRecord): RouteDto => ({
  alias: r.alias,
  description: r.description,
  targets: r.targets,
  createdAt: r.createdAt.toISOString(),
  updatedAt: r.updatedAt.toISOString(),
});

const TTL_MS = 10_000;

/**
 * Admin-managed aliases -> ordered target chains. Every proxied request needs the route table, so it
 * is cached as ONE snapshot (the table is small) for 10 s. An edit through this instance is visible
 * immediately; other instances pick it up within the TTL. No restart is ever needed.
 */
export class RouteService {
  private snapshot: { at: number; byAlias: Map<string, RouteRecord> } | null = null;
  private loading: Promise<Map<string, RouteRecord>> | null = null;

  constructor(
    private readonly repo: RouteRepository,
    /** Provider names that are registered (configured) right now: a route may only point at those. */
    private readonly knownProviders: () => string[],
    private readonly clock: () => Date = () => new Date(),
    private readonly now: () => number = Date.now,
  ) {}

  async list(): Promise<RouteDto[]> {
    return [...(await this.table()).values()].sort((a, b) => a.alias.localeCompare(b.alias)).map(toDto);
  }

  /** The route for `alias`, or null when `alias` is an ordinary model name. */
  async find(alias: string): Promise<RouteRecord | null> {
    return (await this.table()).get(alias) ?? null;
  }

  async put(alias: string, input: PutRouteInput): Promise<{ route: RouteDto; created: boolean }> {
    const known = this.knownProviders();
    for (const [i, t] of input.targets.entries()) {
      if (!known.includes(t.provider)) {
        throw invalidRequest(
          `Provider '${t.provider}' is not configured on this gateway (configured: ${known.join(', ') || 'none'}).`,
          `targets.${i}.provider`,
          'provider_not_configured',
        );
      }
    }
    const { record, created } = await this.repo.upsert({ alias, description: input.description ?? null, targets: input.targets }, this.clock());
    this.snapshot = null;
    return { route: toDto(record), created };
  }

  async remove(alias: string): Promise<void> {
    const removed = await this.repo.remove(alias);
    this.snapshot = null;
    if (!removed) throw notFound(`No route named '${alias}'.`, 'route_not_found');
  }

  private async table(): Promise<Map<string, RouteRecord>> {
    if (this.snapshot && this.now() - this.snapshot.at < TTL_MS) return this.snapshot.byAlias;
    this.loading ??= this.repo
      .listAll()
      .then((rows) => {
        const byAlias = new Map(rows.map((r) => [r.alias, r]));
        this.snapshot = { at: this.now(), byAlias };
        return byAlias;
      })
      .finally(() => {
        this.loading = null;
      });
    return this.loading;
  }
}
