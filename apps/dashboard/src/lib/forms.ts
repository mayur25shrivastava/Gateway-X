import type { ApiKeyDto, CreateApiKeyInput, RouteTarget } from '@gatewayx/shared';

/** Raw values of the key form (everything is a string until validated). */
export interface KeyFormState {
  name: string;
  allowedModels: string;
  monthlyBudgetUsd: string;
  rpm: string;
  tpm: string;
  cacheMode: 'off' | 'exact' | 'semantic';
  pii: '' | 'off' | 'redact' | 'block';
  injection: '' | 'off' | 'flag' | 'block';
  maxOutputTokens: string;
}

export const emptyKeyForm = (): KeyFormState => ({
  name: '',
  allowedModels: '*',
  monthlyBudgetUsd: '',
  rpm: '',
  tpm: '',
  cacheMode: 'exact',
  pii: '',
  injection: '',
  maxOutputTokens: '',
});

export const keyToForm = (k: ApiKeyDto): KeyFormState => ({
  name: k.name,
  allowedModels: k.allowedModels.join(', '),
  monthlyBudgetUsd: k.monthlyBudgetUsd === null ? '' : String(k.monthlyBudgetUsd),
  rpm: k.rateLimit.rpm === null ? '' : String(k.rateLimit.rpm),
  tpm: k.rateLimit.tpm === null ? '' : String(k.rateLimit.tpm),
  cacheMode: k.cacheMode,
  pii: k.guardrails.pii ?? '',
  injection: k.guardrails.injection ?? '',
  maxOutputTokens: k.guardrails.maxOutputTokens === null ? '' : String(k.guardrails.maxOutputTokens),
});

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

function optionalNumber(raw: string, label: string, opts: { integer?: boolean; min: number }): Result<number | null> {
  const s = raw.trim();
  if (s === '') return { ok: true, value: null };
  const n = Number(s);
  if (!Number.isFinite(n)) return { ok: false, error: `${label} must be a number.` };
  if (opts.integer && !Number.isInteger(n)) return { ok: false, error: `${label} must be a whole number.` };
  if (n < opts.min) return { ok: false, error: `${label} must be at least ${opts.min}.` };
  return { ok: true, value: n };
}

/** Turns the form into the API payload (blank = "no limit" / "gateway default" = null). */
export function buildKeyPayload(f: KeyFormState): Result<Required<Pick<CreateApiKeyInput, 'name' | 'allowedModels' | 'monthlyBudgetUsd' | 'rateLimit' | 'cacheMode' | 'guardrails'>>> {
  const name = f.name.trim();
  if (!name) return { ok: false, error: 'Give the key a name.' };
  const models = f.allowedModels.split(/[\s,]+/).filter(Boolean);
  if (models.length === 0) return { ok: false, error: 'Allow at least one model (use * for all).' };
  const budget = optionalNumber(f.monthlyBudgetUsd, 'Monthly budget', { min: 0 });
  if (!budget.ok) return budget;
  const rpm = optionalNumber(f.rpm, 'Requests per minute', { integer: true, min: 1 });
  if (!rpm.ok) return rpm;
  const tpm = optionalNumber(f.tpm, 'Tokens per minute', { integer: true, min: 1 });
  if (!tpm.ok) return tpm;
  const maxOut = optionalNumber(f.maxOutputTokens, 'Max output tokens', { integer: true, min: 1 });
  if (!maxOut.ok) return maxOut;
  return {
    ok: true,
    value: {
      name,
      allowedModels: models,
      monthlyBudgetUsd: budget.value,
      rateLimit: { rpm: rpm.value, tpm: tpm.value },
      cacheMode: f.cacheMode,
      guardrails: { pii: f.pii === '' ? null : f.pii, injection: f.injection === '' ? null : f.injection, maxOutputTokens: maxOut.value },
    },
  };
}

export interface RouteFormState {
  alias: string;
  description: string;
  targets: Array<{ provider: string; model: string }>;
}

export const MAX_ROUTE_TARGETS = 5;
const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function buildRoutePayload(f: RouteFormState): Result<{ alias: string; body: { description: string | null; targets: RouteTarget[] } }> {
  const alias = f.alias.trim();
  if (!ALIAS.test(alias)) return { ok: false, error: 'Alias: 1-64 characters, letters, digits, . _ : - (starting with a letter or digit).' };
  if (f.targets.length === 0) return { ok: false, error: 'Add at least one target.' };
  if (f.targets.length > MAX_ROUTE_TARGETS) return { ok: false, error: `At most ${MAX_ROUTE_TARGETS} targets.` };
  const targets: RouteTarget[] = [];
  for (const [i, t] of f.targets.entries()) {
    if (!t.provider) return { ok: false, error: `Target ${i + 1}: choose a provider.` };
    if (!t.model.trim()) return { ok: false, error: `Target ${i + 1}: enter a model.` };
    targets.push({ provider: t.provider, model: t.model.trim() });
  }
  return { ok: true, value: { alias, body: { description: f.description.trim() || null, targets } } };
}

/** Moves item `from` to `to` (for the up/down buttons of the target list). Returns a new array. */
export function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= items.length || to < 0 || to >= items.length || from === to) return [...items];
  const copy = [...items];
  const [it] = copy.splice(from, 1);
  copy.splice(to, 0, it as T);
  return copy;
}
