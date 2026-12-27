import type { ChatCompletionChunk, ChatCompletionRequest, ChatCompletionResponse } from '@gatewayx/shared';
import type { Logger } from '../observability/logger';
import type { GatewayError } from '../errors/gateway-error';

/** Per-call context handed to every adapter call. */
export interface CallCtx {
  requestId: string;
  /** Aborted when the client disconnects. Adapters MUST cancel the upstream request on abort. */
  signal: AbortSignal;
  log?: Logger;
}

/**
 * The contract every provider implements. Adapters translate to and from the OpenAI wire
 * format, so the rest of the gateway only ever speaks OpenAI. Adding a provider = adding one
 * file that implements this interface plus one line in providers/registry.ts.
 */
export interface ProviderAdapter {
  readonly name: string;

  /** Non-streaming completion. Throws GatewayError on failure. */
  chat(req: ChatCompletionRequest, ctx: CallCtx): Promise<ChatCompletionResponse>;

  /**
   * Streaming completion as OpenAI-format chunks. The upstream request is not made until the
   * first `next()`, so the caller can still return a normal JSON error if it fails before any
   * byte has been sent to the client. A stream that ends without a clean terminator throws.
   */
  chatStream(req: ChatCompletionRequest, ctx: CallCtx): AsyncGenerator<ChatCompletionChunk, void, void>;

  listModels(): string[];

  /** False when the gateway holds no credentials / address for this provider. */
  isConfigured(): boolean;

  /** Convert any thrown value into a GatewayError (with a `retryable` hint for Phase 4). */
  normalizeError(err: unknown): GatewayError;
}
