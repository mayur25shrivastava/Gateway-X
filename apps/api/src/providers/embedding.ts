import type { Config } from '../config/env';

/** Turns text into a vector for the semantic cache. Implementations must throw on any failure. */
export interface Embedder {
  readonly name: string;
  readonly model: string;
  embed(text: string, signal?: AbortSignal): Promise<number[]>;
}

type SemanticCfg = Config['cache']['semantic'];

function timeoutSignal(ms: number, outer?: AbortSignal): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return outer ? AbortSignal.any([t, outer]) : t;
}

function asVector(v: unknown, what: string): number[] {
  if (!Array.isArray(v) || v.length === 0 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    throw new Error(`${what} returned an invalid embedding`);
  }
  return v as number[];
}

/** POST {OPENAI_BASE_URL}/embeddings. Works with any OpenAI-compatible embeddings endpoint. */
export class OpenAIEmbedder implements Embedder {
  readonly name = 'openai';
  readonly model: string;
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly cfg: Pick<SemanticCfg, 'model' | 'dimensions' | 'timeoutMs'>,
  ) {
    this.model = cfg.model;
  }

  async embed(text: string, signal?: AbortSignal): Promise<number[]> {
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, input: text, ...(this.cfg.dimensions ? { dimensions: this.cfg.dimensions } : {}) }),
      signal: timeoutSignal(this.cfg.timeoutMs, signal),
    });
    // Never include the response body in the error: it may echo request content.
    if (!res.ok) throw new Error(`embeddings request failed with HTTP ${res.status}`);
    const json = (await res.json()) as { data?: Array<{ embedding?: unknown }> };
    return asVector(json.data?.[0]?.embedding, 'embeddings endpoint');
  }
}

/** POST {OLLAMA_BASE_URL}/api/embed. */
export class OllamaEmbedder implements Embedder {
  readonly name = 'ollama';
  readonly model: string;
  constructor(
    private readonly baseUrl: string,
    private readonly cfg: Pick<SemanticCfg, 'model' | 'dimensions' | 'timeoutMs'>,
  ) {
    this.model = cfg.model;
  }

  async embed(text: string, signal?: AbortSignal): Promise<number[]> {
    const res = await fetch(`${this.baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: text, ...(this.cfg.dimensions ? { dimensions: this.cfg.dimensions } : {}) }),
      signal: timeoutSignal(this.cfg.timeoutMs, signal),
    });
    if (!res.ok) throw new Error(`ollama embed request failed with HTTP ${res.status}`);
    const json = (await res.json()) as { embeddings?: unknown[] };
    return asVector(json.embeddings?.[0], 'ollama embed');
  }
}

/** Builds the configured embedder, or null when the semantic cache is off. */
export function createEmbedder(config: Config): Embedder | null {
  const s = config.cache.semantic;
  if (!config.cache.enabled || !s.enabled) return null;
  if (s.provider === 'ollama') {
    if (!config.ollama.baseUrl) throw new Error('semantic cache: OLLAMA_BASE_URL is not set');
    return new OllamaEmbedder(config.ollama.baseUrl, s);
  }
  if (!config.openai.apiKey) throw new Error('semantic cache: OPENAI_API_KEY is not set');
  return new OpenAIEmbedder(config.openai.baseUrl, config.openai.apiKey, s);
}

