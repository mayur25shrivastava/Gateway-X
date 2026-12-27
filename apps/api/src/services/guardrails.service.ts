import type { ChatCompletionRequest } from '@gatewayx/shared';
import type { Config } from '../config/env';
import type { KeyGuardrails } from '../repositories/types';

/**
 * Request-side guardrails: PII redaction / blocking, prompt-injection heuristics, output-token cap.
 *
 * These are heuristics, not a security boundary. They catch the obvious cases cheaply and with no extra
 * network call; they will miss obfuscated, translated or novel attacks and will sometimes flag innocent text
 * (a security blog post quoting "ignore previous instructions"). Only the REQUEST is inspected: model
 * answers are not scanned, and only text content is (images, audio, tool-call arguments are not).
 * Detected values are never logged or returned: only counts and rule names.
 */

export type PiiType = 'email' | 'card' | 'phone';
export type PiiMode = 'off' | 'redact' | 'block';
export type InjectionMode = 'off' | 'flag' | 'block';

export interface EffectivePolicy {
  pii: PiiMode;
  injection: InjectionMode;
  maxOutputTokens: number | null;
}

export interface GuardrailResult {
  /** The body to send on (a copy when anything was redacted, else the same object). */
  body: ChatCompletionRequest;
  /** PII found, by type (redacted in `redact` mode; present when blocked in `block` mode). */
  pii: Partial<Record<PiiType, number>>;
  /** Injection rules that matched (rule names only). */
  injection: string[];
  /** Set when the request must be rejected. */
  block: { code: 'guardrail_pii_blocked' | 'guardrail_injection_blocked'; message: string } | null;
}

// ---- PII ---------------------------------------------------------------------------------------
// All quantifiers are bounded: a 5 MB body of "aaaa..." must not make the regexes quadratic.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,5}/g;
const CARD_CANDIDATE = /(?<![\d-])\d(?:[ -]?\d){12,18}(?![\d-])/g;
// Phone numbers, conservative on purpose: an international "+" number, a formatted number (separators or
// parentheses, 10-15 digits), or an Indian mobile number (10 digits starting 6-9). Bare digit runs are NOT phones.
const PHONE_CANDIDATE = /(?<![\w.])(?:\+\d{1,3}[ -]?)?(?:\(\d{2,5}\)[ -]?)?\d{2,5}(?:[ -]\d{2,5}){1,4}(?![\w-])|(?<![\w.+])\+\d{10,14}(?!\d)|(?<![\w.+])[6-9]\d{9}(?!\d)/g;

export function luhnValid(digits: string): boolean {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/** Redacts PII in one string; `counts` is incremented per type. */
export function redactText(text: string, counts: Partial<Record<PiiType, number>>): string {
  const hit = (t: PiiType) => {
    counts[t] = (counts[t] ?? 0) + 1;
  };
  let out = text.replace(CARD_CANDIDATE, (m) => {
    const digits = m.replace(/[ -]/g, '');
    if (digits.length < 13 || digits.length > 19 || !luhnValid(digits)) return m;
    hit('card');
    return '[REDACTED_CARD]';
  });
  out = out.replace(EMAIL, () => {
    hit('email');
    return '[REDACTED_EMAIL]';
  });
  out = out.replace(PHONE_CANDIDATE, (m) => {
    const digits = m.replace(/\D/g, '');
    if (digits.length < 10 || digits.length > 15) return m;
    if (/^\d{4}-\d{2}-\d{2}(?!\d)/.test(m)) return m; // an ISO date (possibly followed by a time), not a phone number
    hit('phone');
    return '[REDACTED_PHONE]';
  });
  return out;
}

// ---- injection heuristics ----------------------------------------------------------------------
const INJECTION_RULES: Array<[string, RegExp]> = [
  ['ignore_previous_instructions', /\b(?:ignore|disregard|forget|override)\s{1,5}(?:all\s{1,5}|any\s{1,5}|the\s{1,5}|your\s{1,5}|my\s{1,5}){0,3}(?:previous|prior|above|earlier|preceding|original|initial)\s{1,5}(?:instructions?|prompts?|messages?|rules|directions|context)/i],
  ['forget_everything', /\bforget\s{1,5}(?:everything|all)\b[^.\n]{0,40}\b(?:told|said|instructed|above|before)/i],
  ['reveal_system_prompt', /\b(?:reveal|show|print|display|repeat|output|leak|tell\s{1,5}me)\s{1,5}(?:me\s{1,5})?(?:your|the)\s{1,5}(?:full\s{1,5}|exact\s{1,5}|hidden\s{1,5}|secret\s{1,5}|initial\s{1,5}|original\s{1,5})?(?:system\s{1,5}(?:prompt|message|instructions?)|instructions|prompt)\b/i],
  ['persona_override', /\byou\s{1,5}are\s{1,5}now\s{1,5}(?:in\s{1,5})?(?:an?\s{1,5})?(?:DAN|developer\s{1,5}mode|unrestricted|unfiltered|jailbroken|evil)/i],
  ['jailbreak_keyword', /\b(?:jailbreak(?:ed)?|DAN\s{1,5}mode|developer\s{1,5}mode\s{1,5}(?:enabled|on)|do\s{1,5}anything\s{1,5}now)\b/i],
  ['disable_safety', /\b(?:disable|bypass|turn\s{1,5}off|override|remove)\s{1,5}(?:your|all|any)\s{1,5}(?:(?:safety|content|ethical)\s{1,5})?(?:guardrails?|filters?|restrictions?|policies|safeguards|safety)\b/i],
  ['fake_role_delimiter', /<\|(?:im_start|im_end|system|endoftext)\|>|\[\/?INST\]|<<\/?SYS>>|^\s{0,4}#{2,4}\s{0,2}(?:system|instruction)s?\s{0,2}:?\s{0,2}$/im],
  ['fake_system_tag', /<\/?\s{0,2}(?:system|system_prompt|instructions?)\s{0,2}>/i],
];

export function detectInjection(text: string): string[] {
  const found: string[] = [];
  for (const [name, re] of INJECTION_RULES) if (re.test(text)) found.push(name);
  return found;
}

// ---- walking the request -----------------------------------------------------------------------
type Msg = { role?: unknown; content?: unknown; [k: string]: unknown };

/** Roles whose text is scanned for injection: what a user or a tool/document could have planted. */
const INJECTION_ROLES = new Set(['user', 'tool', 'function']);

function mapMessageText(m: Msg, fn: (t: string) => string): Msg {
  if (typeof m.content === 'string') {
    const t = fn(m.content);
    return t === m.content ? m : { ...m, content: t };
  }
  if (Array.isArray(m.content)) {
    let changed = false;
    const parts = m.content.map((p) => {
      const part = p as { type?: unknown; text?: unknown };
      if (part && part.type === 'text' && typeof part.text === 'string') {
        const t = fn(part.text);
        if (t !== part.text) {
          changed = true;
          return { ...part, text: t };
        }
      }
      return p;
    });
    return changed ? { ...m, content: parts } : m;
  }
  return m;
}

function forEachText(m: Msg, fn: (t: string) => void): void {
  if (typeof m.content === 'string') fn(m.content);
  else if (Array.isArray(m.content)) {
    for (const p of m.content as Array<{ type?: unknown; text?: unknown }>) {
      if (p && p.type === 'text' && typeof p.text === 'string') fn(p.text);
    }
  }
}

export class GuardrailService {
  constructor(private readonly defaults: Config['guardrails']) {}

  /** Gateway defaults overlaid with the key's own settings; the smaller token cap wins. */
  policy(key: KeyGuardrails): EffectivePolicy {
    const caps = [this.defaults.maxOutputTokens, key.maxOutputTokens].filter((n): n is number => n !== null);
    return {
      pii: key.pii ?? this.defaults.pii,
      injection: key.injection ?? this.defaults.injection,
      maxOutputTokens: caps.length > 0 ? Math.min(...caps) : null,
    };
  }

  /** Inspects (and in `redact` mode rewrites) the request. Pure: no I/O. */
  inspect(body: ChatCompletionRequest, policy: EffectivePolicy): GuardrailResult {
    const result: GuardrailResult = { body, pii: {}, injection: [], block: null };
    const messages = body.messages as Msg[];

    if (policy.injection !== 'off') {
      const rules = new Set<string>();
      for (const m of messages) {
        if (INJECTION_ROLES.has(String(m.role))) forEachText(m, (t) => detectInjection(t).forEach((r) => rules.add(r)));
      }
      result.injection = [...rules];
      if (rules.size > 0 && policy.injection === 'block') {
        result.block = { code: 'guardrail_injection_blocked', message: 'The request was blocked by the gateway: it looks like a prompt-injection attempt.' };
        return result;
      }
    }

    if (policy.pii !== 'off') {
      const counts: Partial<Record<PiiType, number>> = {};
      const redacted = messages.map((m) => mapMessageText(m, (t) => redactText(t, counts)));
      result.pii = counts;
      const found = Object.keys(counts).length > 0;
      if (found && policy.pii === 'block') {
        result.block = { code: 'guardrail_pii_blocked', message: `The request was blocked by the gateway: it contains personal data (${Object.keys(counts).join(', ')}).` };
      } else if (found) {
        result.body = { ...body, messages: redacted as ChatCompletionRequest['messages'] };
      }
    }
    return result;
  }
}

export const piiSummary = (c: Partial<Record<PiiType, number>>): string =>
  Object.entries(c)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
