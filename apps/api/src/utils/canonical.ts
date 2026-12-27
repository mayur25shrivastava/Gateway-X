import { createHash } from 'node:crypto';

/**
 * Deterministic JSON: object keys sorted recursively, `undefined` members dropped, so two requests
 * that differ only in key order serialize (and therefore hash) identically. Array order is kept.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortDeep(value));
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : sortDeep(x)));
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(o).sort()) {
      if (o[k] !== undefined) out[k] = sortDeep(o[k]);
    }
    return out;
  }
  return v;
}

export const sha256Hex = (s: string): string => createHash('sha256').update(s).digest('hex');

export const hashCanonical = (value: unknown): string => sha256Hex(canonicalize(value));
