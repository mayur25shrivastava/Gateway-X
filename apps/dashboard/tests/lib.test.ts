import { describe, expect, it } from 'vitest';
import { buildQuery } from '../src/api/client';
import { daysAgo, formatCompact, formatMs, formatPct, formatUsd, relativeTime, utcDay } from '../src/lib/format';
import { buildKeyPayload, buildRoutePayload, emptyKeyForm, moveItem } from '../src/lib/forms';
import { niceScale } from '../src/components/charts';

describe('buildQuery', () => {
  it('omits empty values and encodes the rest', () => {
    expect(buildQuery({ a: '', b: undefined, c: null, d: 'x y', e: 0, f: false })).toBe('?d=x+y&e=0&f=false');
    expect(buildQuery()).toBe('');
  });
});

describe('formatters', () => {
  it('formatUsd keeps precision for tiny costs and null means unknown', () => {
    expect(formatUsd(0)).toBe('$0.00');
    expect(formatUsd(0.000003)).toBe('$0.000003');
    expect(formatUsd(1234.5)).toBe('$1,234.50');
    expect(formatUsd(null)).toBe('n/a');
  });
  it('formatPct / formatMs / formatCompact', () => {
    expect(formatPct(0.1667)).toBe('16.7%');
    expect(formatPct(null)).toBe('n/a');
    expect(formatMs(250.4)).toBe('250 ms');
    expect(formatMs(1500)).toBe('1.50 s');
    expect(formatCompact(999)).toBe('999');
    expect(formatCompact(1500)).toBe('1.5k');
    expect(formatCompact(2_000_000)).toBe('2M');
  });
  it('relativeTime and UTC day helpers', () => {
    const now = Date.parse('2026-12-25T10:00:00Z');
    expect(relativeTime('2026-12-25T09:59:58Z', now)).toBe('just now');
    expect(relativeTime('2026-12-25T09:30:00Z', now)).toBe('30m ago');
    expect(relativeTime(null)).toBe('never');
    expect(utcDay(new Date('2026-12-25T23:59:59Z'))).toBe('2026-12-25');
    expect(daysAgo(6, new Date('2026-12-25T01:00:00Z'))).toBe('2026-12-19');
  });
});

describe('buildKeyPayload', () => {
  const base = { ...emptyKeyForm(), name: ' app ' };
  it('blank limits become null and the name is trimmed', () => {
    const r = buildKeyPayload(base);
    expect(r).toMatchObject({ ok: true, value: { name: 'app', monthlyBudgetUsd: null, rateLimit: { rpm: null, tpm: null }, guardrails: { pii: null, injection: null, maxOutputTokens: null } } });
  });
  it('parses numbers and model lists', () => {
    const r = buildKeyPayload({ ...base, allowedModels: 'gpt-4o, claude-x  smart', monthlyBudgetUsd: '5.5', rpm: '100', pii: 'redact', maxOutputTokens: '256' });
    expect(r).toMatchObject({ ok: true, value: { allowedModels: ['gpt-4o', 'claude-x', 'smart'], monthlyBudgetUsd: 5.5, rateLimit: { rpm: 100 }, guardrails: { pii: 'redact', maxOutputTokens: 256 } } });
  });
  it.each([
    [{ name: '  ' }, /name/],
    [{ allowedModels: ' , ' }, /model/],
    [{ monthlyBudgetUsd: 'abc' }, /Monthly budget/],
    [{ monthlyBudgetUsd: '-1' }, /at least 0/],
    [{ rpm: '1.5' }, /whole number/],
    [{ tpm: '0' }, /at least 1/],
    [{ maxOutputTokens: '0' }, /at least 1/],
  ])('rejects %j', (patch, msg) => {
    const r = buildKeyPayload({ ...base, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
});

describe('buildRoutePayload / moveItem', () => {
  const ok = { alias: 'smart', description: ' ', targets: [{ provider: 'openai', model: ' gpt-4o ' }] };
  it('accepts a valid route and normalises it', () => {
    expect(buildRoutePayload(ok)).toEqual({ ok: true, value: { alias: 'smart', body: { description: null, targets: [{ provider: 'openai', model: 'gpt-4o' }] } } });
  });
  it.each([
    [{ alias: 'bad alias!' }, /Alias/],
    [{ alias: '-x' }, /Alias/],
    [{ targets: [] }, /at least one/],
    [{ targets: [{ provider: '', model: 'x' }] }, /choose a provider/],
    [{ targets: [{ provider: 'openai', model: ' ' }] }, /enter a model/],
    [{ targets: Array.from({ length: 6 }, () => ({ provider: 'openai', model: 'x' })) }, /At most 5/],
  ])('rejects %j', (patch, msg) => {
    const r = buildRoutePayload({ ...ok, ...patch });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(msg);
  });
  it('moveItem reorders without mutating and ignores out-of-range moves', () => {
    const a = [1, 2, 3];
    expect(moveItem(a, 2, 0)).toEqual([3, 1, 2]);
    expect(a).toEqual([1, 2, 3]);
    expect(moveItem(a, 0, 3)).toEqual([1, 2, 3]);
    expect(moveItem(a, -1, 1)).toEqual([1, 2, 3]);
  });
});

describe('niceScale', () => {
  it('rounds the axis up to a round number', () => {
    expect(niceScale(6)).toEqual({ max: 6, step: 2 });
    expect(niceScale(7)).toEqual({ max: 8, step: 2 });
    expect(niceScale(0)).toMatchObject({ max: 1 });
    const s = niceScale(0.000003);
    expect(s.max).toBeGreaterThanOrEqual(0.000003);
  });
});
