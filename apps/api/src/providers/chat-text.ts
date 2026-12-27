import type { ChatCompletionRequest } from '@gatewayx/shared';
import { GatewayError, invalidRequest } from '../errors/gateway-error';

/**
 * The text-only subset of the OpenAI chat format, which is what the Anthropic, Gemini and Ollama
 * adapters translate. Anything we cannot translate FAITHFULLY is rejected with
 * `unsupported_by_provider` instead of being silently dropped (a dropped `tools` array would make
 * the model answer as if it had no tools, which is a wrong answer, not a degraded one). The error is
 * marked `fallback`, so in a fallback chain the next target (e.g. OpenAI) gets to serve it.
 */
export interface TextTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface TextRequest {
  system: string | null;
  turns: TextTurn[];
  maxTokens: number | null;
  temperature: number | null;
  topP: number | null;
  stop: string[];
}

export const unsupported = (provider: string, what: string): GatewayError =>
  new GatewayError(400, 'invalid_request_error', `The ${provider} adapter does not support ${what}; this gateway currently translates plain text chat for it.`, {
    code: 'unsupported_by_provider',
    fallback: true,
  });

const present = (v: unknown): boolean => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0);

function contentText(provider: string, content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      const p = part as { type?: unknown; text?: unknown };
      if (p && p.type === 'text' && typeof p.text === 'string') texts.push(p.text);
      else throw unsupported(provider, 'non-text content parts (images, audio, files)');
    }
    return texts.join('\n');
  }
  throw invalidRequest('Invalid message content.', 'messages', 'invalid_value');
}

export function toTextRequest(provider: string, req: ChatCompletionRequest): TextRequest {
  const r = req as Record<string, unknown>;
  if (present(r.tools) || present(r.functions) || present(r.tool_choice) || present(r.function_call)) {
    throw unsupported(provider, 'tool / function calling');
  }
  const rf = r.response_format as { type?: unknown } | null | undefined;
  if (rf && typeof rf === 'object' && rf.type !== undefined && rf.type !== 'text') throw unsupported(provider, 'response_format other than "text"');
  if (typeof r.n === 'number' && r.n > 1) throw unsupported(provider, 'n > 1');
  if (r.logprobs === true) throw unsupported(provider, 'logprobs');
  if (Array.isArray(r.modalities) && r.modalities.some((m) => m !== 'text')) throw unsupported(provider, 'non-text output modalities');

  const system: string[] = [];
  const turns: TextTurn[] = [];
  for (const m of req.messages) {
    const msg = m as Record<string, unknown>;
    if (m.role === 'tool' || m.role === 'function') throw unsupported(provider, 'tool messages');
    if (present(msg.tool_calls) || present(msg.function_call)) throw unsupported(provider, 'tool calls in the conversation');
    const text = contentText(provider, m.content);
    if (m.role === 'system' || m.role === 'developer') {
      system.push(text);
      continue;
    }
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.text += `\n\n${text}`; // providers want alternating turns
    else turns.push({ role, text });
  }
  if (turns.length === 0) throw invalidRequest('messages must include at least one user or assistant message.', 'messages', 'invalid_value');

  const maxTokens = (r.max_completion_tokens ?? r.max_tokens) as number | null | undefined;
  const stop = typeof r.stop === 'string' ? [r.stop] : Array.isArray(r.stop) ? r.stop.filter((s): s is string => typeof s === 'string') : [];
  return {
    system: system.length > 0 ? system.join('\n\n') : null,
    turns,
    maxTokens: typeof maxTokens === 'number' ? maxTokens : null,
    temperature: typeof r.temperature === 'number' ? r.temperature : null,
    topP: typeof r.top_p === 'number' ? r.top_p : null,
    stop,
  };
}
