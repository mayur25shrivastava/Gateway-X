import type { RouteTarget } from '@gatewayx/shared';

export interface RouteRecord {
  alias: string;
  description: string | null;
  targets: RouteTarget[];
  createdAt: Date;
  updatedAt: Date;
}

export interface RouteRepository {
  /** Every route (the set is small: it is cached as one snapshot). */
  listAll(): Promise<RouteRecord[]>;
  /** Create or replace the route for `alias`. `created` tells the caller which one happened. */
  upsert(input: { alias: string; description: string | null; targets: RouteTarget[] }, at: Date): Promise<{ record: RouteRecord; created: boolean }>;
  /** True if something was deleted. */
  remove(alias: string): Promise<boolean>;
}
