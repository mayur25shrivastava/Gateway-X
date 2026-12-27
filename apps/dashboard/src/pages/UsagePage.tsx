import { useMemo, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { BarChart, LineChart } from '../components/charts';
import { Banner, EmptyState, PageHeader, Spinner, Stat } from '../components/ui';
import { daysAgo, formatCompact, formatInt, formatPct, formatUsd, utcDay } from '../lib/format';
import { useAsync } from '../lib/useAsync';

const RANGES = [
  { label: 'Last 7 days', days: 6 },
  { label: 'Last 30 days', days: 29 },
  { label: 'Last 90 days', days: 89 },
];

export function UsagePage() {
  const { api } = useAuth();
  const [days, setDays] = useState(29);
  const [keyId, setKeyId] = useState('');
  const from = useMemo(() => daysAgo(days), [days]);
  const to = utcDay(new Date());

  const keys = useAsync(() => api.listKeys(), [api]);
  const byDay = useAsync(() => api.usage({ from, to, groupBy: 'day', keyId: keyId || undefined }), [api, from, to, keyId]);
  const byModel = useAsync(() => api.usage({ from, to, groupBy: 'model', keyId: keyId || undefined }), [api, from, to, keyId]);
  const byKey = useAsync(() => api.usage({ from, to, groupBy: 'key', keyId: keyId || undefined }), [api, from, to, keyId]);

  const keyName = (id: string) => keys.data?.find((k) => k.id === id)?.name ?? `${id.slice(0, 8)}...`;
  const t = byDay.data?.totals;
  const error = byDay.error ?? byModel.error ?? byKey.error;

  // Fill days without traffic with zeros so the charts show gaps honestly.
  const series = useMemo(() => {
    const rows = new Map((byDay.data?.data ?? []).map((r) => [r.group, r]));
    const out: Array<{ day: string; ok: number; errors: number; cost: number }> = [];
    for (let i = days; i >= 0; i--) {
      const d = daysAgo(i);
      const r = rows.get(d);
      out.push({ day: d, ok: r ? r.requests - r.errors : 0, errors: r?.errors ?? 0, cost: r?.costUsd ?? 0 });
    }
    return out;
  }, [byDay.data, days]);

  return (
    <>
      <PageHeader
        title="Usage and cost"
        subtitle="Your keys only. Days are UTC."
        actions={
          <div className="filters">
            <select aria-label="Date range" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {RANGES.map((r) => (
                <option key={r.days} value={r.days}>
                  {r.label}
                </option>
              ))}
            </select>
            <select aria-label="Key" value={keyId} onChange={(e) => setKeyId(e.target.value)}>
              <option value="">All keys</option>
              {keys.data?.map((k) => (
                <option key={k.id} value={k.id}>
                  {k.name}
                </option>
              ))}
            </select>
          </div>
        }
      />
      {error && <Banner>{error}</Banner>}
      {byDay.loading && !byDay.data ? (
        <Spinner />
      ) : t && t.requests === 0 ? (
        <EmptyState title="No traffic in this range">Send a request through the gateway with one of your keys and it will show up here.</EmptyState>
      ) : (
        t && (
          <>
            <section className="stats" aria-label="Totals">
              <Stat label="Requests" value={formatInt(t.requests)} sub={`${formatInt(t.errors)} errors (${formatPct(t.requests ? t.errors / t.requests : null)})`} />
              <Stat label="Tokens" value={formatCompact(t.inputTokens + t.outputTokens)} sub={`${formatCompact(t.inputTokens)} in / ${formatCompact(t.outputTokens)} out`} />
              <Stat label="Cost" value={formatUsd(t.costUsd)} sub={t.unpricedRequests > 0 ? `${formatInt(t.unpricedRequests)} requests unpriced` : 'all requests priced'} tone={t.unpricedRequests > 0 ? 'warn' : undefined} />
              <Stat label="Cache hit rate" value={formatPct(t.cacheHitRate)} sub={`${formatInt(t.cacheHits)} hits / ${formatInt(t.cacheMisses)} misses`} />
            </section>
            {t.unpricedRequests > 0 && <Banner kind="warn">{formatInt(t.unpricedRequests)} requests used a model with no price, so their cost is unknown (not zero). Add prices on the Pricing page.</Banner>}

            <div className="grid-2">
              <section className="card">
                <h2>Requests per day</h2>
                <BarChart label="Requests per day" data={series.map((s) => ({ label: s.day, values: [s.ok, s.errors] }))} series={[{ name: 'ok', className: 'chart-ok' }, { name: 'errors', className: 'chart-bad' }]} />
              </section>
              <section className="card">
                <h2>Cost per day</h2>
                <LineChart label="Cost per day" data={series.map((s) => ({ label: s.day, value: s.cost }))} format={formatUsd} seriesName="USD" />
              </section>
            </div>

            <div className="grid-2 wide">
              <section className="card">
                <h2>By model</h2>
                <UsageTable rows={byModel.data?.data ?? []} groupLabel="Model" nameOf={(g) => g} />
              </section>
              <section className="card">
                <h2>By key</h2>
                <UsageTable rows={byKey.data?.data ?? []} groupLabel="Key" nameOf={keyName} />
              </section>
            </div>
          </>
        )
      )}
    </>
  );
}

function UsageTable({ rows, groupLabel, nameOf }: { rows: NonNullable<ReturnType<typeof useAsync<import('@gatewayx/shared').UsageResponse>>['data']>['data']; groupLabel: string; nameOf: (g: string) => string }) {
  if (rows.length === 0) return <p className="muted">Nothing yet.</p>;
  const sorted = [...rows].sort((a, b) => b.requests - a.requests);
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>{groupLabel}</th>
            <th className="num">Requests</th>
            <th className="num">Errors</th>
            <th className="num">Tokens</th>
            <th className="num">Cost</th>
            <th className="num">Cache hit</th>
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={r.group}>
              <td>{nameOf(r.group)}</td>
              <td className="num">{formatInt(r.requests)}</td>
              <td className="num">{formatInt(r.errors)}</td>
              <td className="num">{formatCompact(r.inputTokens + r.outputTokens)}</td>
              <td className="num">{formatUsd(r.costUsd)}{r.unpricedRequests > 0 ? '*' : ''}</td>
              <td className="num">{formatPct(r.cacheHitRate, 0)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {sorted.some((r) => r.unpricedRequests > 0) && <p className="muted small">* includes requests with no price (cost unknown).</p>}
    </div>
  );
}
