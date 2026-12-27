import type { ChatCompletionRequest, ChatCompletionResponse, ModelList, ProviderHealthDto } from '@gatewayx/shared';
import type { CallCtx } from '../providers/provider.interface';
import type { ProviderRegistry } from '../providers/registry';
import { modelAllowed } from '../utils/modelMatch';
import { BreakerRegistry } from './circuit-breaker';
import type { Resilience, StreamHandle, Target } from './resilience';
import type { RouteService } from './route.service';

const STARTED_AT = Math.floor(Date.now() / 1000);

/**
 * Orchestrates a proxied request: resolve the model name to a chain of targets (an admin-defined alias,
 * or the one provider that lists the model), then run it through the resilience layer.
 */
export class ProxyService {
  constructor(
    private readonly registry: ProviderRegistry,
    private readonly routes: RouteService,
    private readonly resilience: Resilience,
    private readonly breakers: BreakerRegistry,
  ) {}

  /** An alias wins over a real model of the same name: that is how "gpt-4o-mini" can be given a fallback. */
  private async targetsFor(model: string): Promise<Target[]> {
    const route = await this.routes.find(model);
    if (route) return route.targets;
    return [{ provider: this.registry.providerFor(model).name, model }];
  }

  async chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<{ provider: string; model: string; attempts: number; body: ChatCompletionResponse }> {
    return this.resilience.chat(await this.targetsFor(req.model), req, ctx);
  }

  chatStream(req: ChatCompletionRequest, ctx: CallCtx): StreamHandle {
    // Resolving the route is async, so it happens inside the lazily-started stream.
    const self = this;
    let inner: StreamHandle | null = null;
    async function* generate() {
      inner = self.resilience.chatStream(await self.targetsFor(req.model), req, ctx);
      yield* inner.stream;
    }
    return {
      stream: generate(),
      served: () => inner?.served() ?? null,
      attempts: () => inner?.attempts() ?? 0,
    };
  }

  /** Models the caller may use: provider models plus route aliases, filtered by the key's allow-list. */
  async listModels(allowed: readonly string[] = ['*']): Promise<ModelList> {
    const byId = new Map<string, { id: string; owned_by: string }>();
    for (const adapter of this.registry.all()) {
      for (const id of adapter.listModels()) byId.set(id, { id, owned_by: adapter.name });
    }
    for (const r of await this.routes.list()) byId.set(r.alias, { id: r.alias, owned_by: 'gatewayx' });
    const data = [...byId.values()]
      .filter((m) => modelAllowed(allowed, m.id))
      .map((m) => ({ id: m.id, object: 'model' as const, created: STARTED_AT, owned_by: m.owned_by }));
    return { object: 'list', data };
  }

  /** Provider list with circuit-breaker state, for the admin API / dashboard. */
  health(): ProviderHealthDto[] {
    return this.registry.all().map((a) => ({
      name: a.name,
      configured: a.isConfigured(),
      models: a.listModels(),
      circuit: this.breakers.get(a.name).snapshot(),
    }));
  }
}
