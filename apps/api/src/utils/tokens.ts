import { Tiktoken } from 'js-tiktoken/lite';
import o200k_base from 'js-tiktoken/ranks/o200k_base';
import type { ChatCompletionRequest } from '@gatewayx/shared';

/**
 * Token ESTIMATION. The provider's own `usage` numbers are always preferred for billing; this is
 * used (a) before the call, to reserve tokens against the TPM limit, and (b) as a fallback when a
 * provider reports no usage (e.g. a stream that is cut off). It uses the o200k_base encoding for
 * every model: exact for the GPT-4o family, close (a few percent) for others.
 */
let encoder: Tiktoken | undefined;
const getEncoder = () => (encoder ??= new Tiktoken(o200k_base));

/** Above this size, encoding would block the event loop for too long; fall back to a heuristic. */
const MAX_EXACT_CHARS = 200_000;
/** Conservative (over-)estimate for huge texts: real text averages ~4 chars/token. */
const CHARS_PER_TOKEN_FALLBACK = 3;

export function countTokens(text: string): number {
  if (!text) return 0;
  if (text.length > MAX_EXACT_CHARS) return Math.ceil(text.length / CHARS_PER_TOKEN_FALLBACK);
  // [] / [] = treat special-token strings such as "<|endoftext|>" in user text as ordinary text
  // instead of throwing.
  return getEncoder().encode(text, [], []).length;
}

/**
 * Prompt size following the OpenAI chat-format accounting: ~3 tokens of framing per message,
 * 3 tokens priming the reply, plus the content. Images and audio parts are not counted (the
 * gateway does not support vision yet; see roadmap "out of scope").
 */
export function estimateInputTokens(req: ChatCompletionRequest): number {
  let total = 3;
  for (const m of req.messages) {
    total += 3 + countTokens(m.role);
    if (typeof m.content === 'string') total += countTokens(m.content);
    else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        const p = part as { type?: unknown; text?: unknown };
        if (p && p.type === 'text' && typeof p.text === 'string') total += countTokens(p.text);
      }
    }
    if (typeof m.name === 'string') total += countTokens(m.name) + 1;
    if (m.tool_calls !== undefined) total += countTokens(JSON.stringify(m.tool_calls));
    if (m.function_call !== undefined) total += countTokens(JSON.stringify(m.function_call));
  }
  if (req.tools !== undefined) total += countTokens(JSON.stringify(req.tools));
  if (req.functions !== undefined) total += countTokens(JSON.stringify(req.functions));
  return total;
}

/**
 * Tokens to reserve against the TPM limit before the call: prompt + the most output the request
 * could produce (`max_completion_tokens` / `max_tokens`, times `n` choices; or a configured default
 * when the caller sets no cap). Settled to the real usage afterwards.
 */
export function estimateReservation(req: ChatCompletionRequest, inputTokens: number, defaultOutput: number): number {
  const cap = req.max_completion_tokens ?? req.max_tokens ?? defaultOutput;
  const n = typeof req.n === 'number' && req.n > 0 ? Math.min(req.n, 128) : 1;
  return inputTokens + cap * n;
}
