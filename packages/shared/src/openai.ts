import { z } from 'zod';

/**
 * OpenAI chat-completions wire format (the gateway's canonical internal format).
 *
 * We validate only the fields the gateway itself needs to reason about. Everything else
 * (tools, response_format, seed, ...) is carried through untouched via `.passthrough()` so
 * that official OpenAI SDKs keep working without the gateway having to know every parameter.
 */

export const chatMessageSchema = z
  .object({
    role: z.enum(['system', 'developer', 'user', 'assistant', 'tool', 'function']),
    // string, an array of content parts (text / image_url / ...), or null (assistant tool calls)
    content: z.union([z.string(), z.array(z.unknown()), z.null()]).optional(),
  })
  .passthrough();

export const chatCompletionRequestSchema = z
  .object({
    model: z.string().min(1, 'model must be a non-empty string'),
    messages: z.array(chatMessageSchema).min(1, 'messages must contain at least one message'),
    stream: z.boolean().optional(),
    stream_options: z.object({}).passthrough().nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    max_tokens: z.number().int().positive().nullable().optional(),
    max_completion_tokens: z.number().int().positive().nullable().optional(),
  })
  .passthrough();

export type ChatMessage = z.infer<typeof chatMessageSchema>;
export type ChatCompletionRequest = z.infer<typeof chatCompletionRequestSchema>;

/** Non-streaming response. Loosely typed on purpose: the OpenAI adapter passes it through. */
export interface ChatCompletionResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: unknown[];
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    [k: string]: unknown;
  };
  [k: string]: unknown;
}

/** One SSE `data:` payload of a streamed completion. */
export interface ChatCompletionChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: unknown[];
  usage?: ChatCompletionResponse['usage'] | null;
  [k: string]: unknown;
}

export interface ModelObject {
  id: string;
  object: 'model';
  created: number;
  owned_by: string;
}

export interface ModelList {
  object: 'list';
  data: ModelObject[];
}

/** OpenAI-style error envelope used for every error the gateway returns. */
export interface OpenAIErrorBody {
  error: {
    message: string;
    type: string;
    param: string | null;
    code: string | null;
  };
}
