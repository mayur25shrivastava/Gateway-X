import type { Config } from '../config/env';
import { GatewayError } from '../errors/gateway-error';
import { AnthropicAdapter } from './anthropic.adapter';
import { GeminiAdapter } from './gemini.adapter';
import { OllamaAdapter } from './ollama.adapter';
import { OpenAIAdapter } from './openai.adapter';
import type { ProviderAdapter } from './provider.interface';

/** Name of the provider that receives model names nobody claims (as in Phase 1). */
export const DEFAULT_PROVIDER = 'openai';

/**
 * Holds the configured provider adapters. Which TARGETS a request goes to (aliases, fallback
 * chains) is decided by RouteService + Resilience; the registry only answers "who is provider X"
 * and "which provider lists model M".
 */
export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  register(adapter: ProviderAdapter): this {
    this.adapters.set(adapter.name, adapter);
    return this;
  }

  get(name: string): ProviderAdapter {
    const adapter = this.adapters.get(name);
    if (!adapter) {
      throw new GatewayError(503, 'provider_unavailable', `Provider "${name}" is not registered`, {
        code: 'provider_not_configured',
      });
    }
    return adapter;
  }

  names(): string[] {
    return [...this.adapters.keys()];
  }

  all(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }

  /**
   * Which provider serves a bare model name: the first one that lists it (registration order); an
   * unlisted model goes to the default provider unchanged, exactly as before multi-provider support.
   */
  providerFor(model: string): ProviderAdapter {
    return this.all().find((a) => a.listModels().includes(model)) ?? this.get(DEFAULT_PROVIDER);
  }
}

export function createProviderRegistry(config: Config): ProviderRegistry {
  const timing = { timeoutMs: config.timeouts.upstreamMs, streamIdleTimeoutMs: config.timeouts.streamIdleMs };
  const registry = new ProviderRegistry().register(
    new OpenAIAdapter({ apiKey: config.openai.apiKey, baseUrl: config.openai.baseUrl, models: config.openai.models, ...timing }),
  );
  // The others exist only when configured, so an unconfigured provider never claims a model name.
  if (config.anthropic.apiKey) {
    registry.register(new AnthropicAdapter({ ...timing, apiKey: config.anthropic.apiKey, baseUrl: config.anthropic.baseUrl, models: config.anthropic.models, defaultMaxTokens: config.anthropic.defaultMaxTokens }));
  }
  if (config.gemini.apiKey) {
    registry.register(new GeminiAdapter({ ...timing, apiKey: config.gemini.apiKey, baseUrl: config.gemini.baseUrl, models: config.gemini.models }));
  }
  if (config.ollama.baseUrl) {
    registry.register(new OllamaAdapter({ ...timing, baseUrl: config.ollama.baseUrl, models: config.ollama.models }));
  }
  return registry;
}
