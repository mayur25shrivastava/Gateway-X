import type { PricingDto, PutPricingInput } from '@gatewayx/shared';
import type { PricingRecord, PricingRepository } from '../repositories/usage-types';

export const toPricingDto = (p: PricingRecord): PricingDto => ({
  id: p.id,
  provider: p.provider,
  model: p.model,
  inputPer1MTokensUsd: p.inputPer1MTokensUsd,
  outputPer1MTokensUsd: p.outputPer1MTokensUsd,
  effectiveFrom: p.effectiveFrom.toISOString(),
  createdAt: p.createdAt.toISOString(),
});

/** micro-USD = tokens x (USD per 1M tokens): the 1e6 of "per 1M" cancels the 1e6 of "micro". */
export function costMicros(price: Pick<PricingRecord, 'inputPer1MTokensUsd' | 'outputPer1MTokensUsd'>, inputTokens: number, outputTokens: number): number {
  return Math.round(inputTokens * price.inputPer1MTokensUsd + outputTokens * price.outputPer1MTokensUsd);
}

const CACHE_TTL_MS = 30_000;

/**
 * Price table access. Lookups are cached for 30s (a MongoDB query per proxied request would be
 * wasteful); an admin change invalidates this instance's cache immediately, other instances pick it
 * up within the TTL.
 */
export class PricingService {
  private readonly cache = new Map<string, { at: number; value: PricingRecord | null }>();

  constructor(
    private readonly repo: PricingRepository,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async list(): Promise<PricingDto[]> {
    return (await this.repo.listAll()).map(toPricingDto);
  }

  async add(input: PutPricingInput): Promise<PricingDto> {
    const rec = await this.repo.add({
      provider: input.provider,
      model: input.model,
      inputPer1MTokensUsd: input.inputPer1MTokensUsd,
      outputPer1MTokensUsd: input.outputPer1MTokensUsd,
      effectiveFrom: input.effectiveFrom ? new Date(input.effectiveFrom) : this.clock(),
    });
    this.cache.clear();
    return toPricingDto(rec);
  }

  /** First price found for any of `models` (the requested model first, then the upstream-reported one). */
  async find(provider: string, models: Array<string | null>, at: Date): Promise<PricingRecord | null> {
    for (const model of models) {
      if (!model) continue;
      const hit = await this.findOne(provider, model, at);
      if (hit) return hit;
    }
    return null;
  }

  private async findOne(provider: string, model: string, at: Date): Promise<PricingRecord | null> {
    const k = `${provider}|${model}`;
    const now = this.clock().getTime();
    const cached = this.cache.get(k);
    if (cached && now - cached.at < CACHE_TTL_MS && Math.abs(at.getTime() - now) < CACHE_TTL_MS) return cached.value;
    const value = await this.repo.findEffective(provider, model, at);
    if (Math.abs(at.getTime() - now) < CACHE_TTL_MS) this.cache.set(k, { at: now, value }); // only cache "current" lookups
    return value;
  }
}
