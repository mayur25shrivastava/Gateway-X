export const formatInt = (n: number): string => n.toLocaleString('en-US');

/** USD with enough precision for tiny per-request costs: $0.000123, $12.34. */
export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return 'n/a';
  if (n === 0) return '$0.00';
  if (Math.abs(n) < 0.01) return `$${n.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')}`;
  return `$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export const formatPct = (n: number | null | undefined, digits = 1): string => (n === null || n === undefined ? 'n/a' : `${(n * 100).toFixed(digits)}%`);

export function formatMs(n: number | null | undefined): string {
  if (n === null || n === undefined) return '-';
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
}

export function formatCompact(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(n);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' });
}

export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.round((now - new Date(iso).getTime()) / 1000);
  if (s < 5) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** YYYY-MM-DD in UTC, which is what the usage API groups by. */
export const utcDay = (d: Date): string => d.toISOString().slice(0, 10);

export function daysAgo(n: number, from = new Date()): string {
  return utcDay(new Date(from.getTime() - n * 86_400_000));
}
