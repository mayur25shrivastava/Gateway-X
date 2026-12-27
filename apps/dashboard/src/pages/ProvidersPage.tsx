import { useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext';
import { Badge, Banner, ConfirmDialog, PageHeader, Spinner, Stat, useToast } from '../components/ui';
import { formatInt, formatPct, relativeTime } from '../lib/format';
import { errMsg, useAsync } from '../lib/useAsync';

const circuitTone = { closed: 'ok', half_open: 'warn', open: 'bad' } as const;
const circuitText = { closed: 'closed', half_open: 'half-open (probing)', open: 'OPEN' } as const;

export function ProvidersPage() {
  const { api, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const providers = useAsync(() => api.providers(), [api]);
  const stats = useAsync(() => api.cacheStats(), [api]);
  const [auto, setAuto] = useState(true);
  const [confirmAll, setConfirmAll] = useState(false);
  const [busy, setBusy] = useState(false);
  const { toast, show } = useToast();

  const { reload: reloadProviders } = providers;
  const { reload: reloadStats } = stats;
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => {
      reloadProviders();
      reloadStats();
    }, 5000);
    return () => clearInterval(t);
  }, [auto, reloadProviders, reloadStats]);

  const invalidate = async (scope: 'mine' | 'all') => {
    setBusy(true);
    try {
      await api.invalidateCache(scope);
      show(scope === 'all' ? 'Every cached answer was invalidated' : 'Your cached answers were invalidated');
      reloadStats();
    } catch (e) {
      show(errMsg(e), 'error');
    } finally {
      setBusy(false);
      setConfirmAll(false);
    }
  };

  const s = stats.data;
  return (
    <>
      <PageHeader
        title="Providers and cache"
        subtitle="Live state of each upstream provider's circuit breaker, and the response cache."
        actions={
          <label className="check">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Refresh every 5 s
          </label>
        }
      />
      {providers.error && <Banner>{providers.error}</Banner>}
      {providers.loading && !providers.data ? (
        <Spinner />
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Configured</th>
                <th>Circuit</th>
                <th className="num">Successes</th>
                <th className="num">Failures</th>
                <th className="num">Opened</th>
                <th>Last failure</th>
                <th>Models</th>
              </tr>
            </thead>
            <tbody>
              {providers.data?.map((p) => (
                <tr key={p.name} data-testid="provider-row">
                  <td>
                    <strong>{p.name}</strong>
                  </td>
                  <td>{p.configured ? <Badge tone="ok">yes</Badge> : <Badge>not configured</Badge>}</td>
                  <td>{p.configured ? <Badge tone={circuitTone[p.circuit.state]}>{circuitText[p.circuit.state]}</Badge> : '-'}</td>
                  <td className="num">{formatInt(p.circuit.successes)}</td>
                  <td className="num">{formatInt(p.circuit.failures)}</td>
                  <td className="num">{formatInt(p.circuit.opens)}</td>
                  <td>
                    {p.circuit.lastFailureAt ? (
                      <>
                        {relativeTime(p.circuit.lastFailureAt)} <span className="muted small">{p.circuit.lastErrorCode}</span>
                      </>
                    ) : (
                      '-'
                    )}
                  </td>
                  <td className="wrap">{p.models.join(', ') || '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">Circuit state is per gateway instance and lives in memory (resets on restart).</p>
        </div>
      )}

      <h2 className="section-title">Response cache</h2>
      {stats.error && <Banner>{stats.error}</Banner>}
      {s && (
        <section className="stats" aria-label="Cache statistics">
          <Stat label="Hit rate" value={formatPct(s.hitRate)} sub="hits / (hits + misses)" />
          <Stat label="Hits" value={formatInt(s.hitsExact + s.hitsSemantic)} sub={`${formatInt(s.hitsExact)} exact, ${formatInt(s.hitsSemantic)} semantic`} />
          <Stat label="Misses" value={formatInt(s.misses)} sub={`${formatInt(s.stores)} stored`} />
          <Stat label="Errors" value={formatInt(s.errors)} sub={`${formatInt(s.embedCalls)} embedding calls`} tone={s.errors > 0 ? 'warn' : undefined} />
        </section>
      )}
      <div className="row-actions">
        <button className="btn" disabled={busy} onClick={() => invalidate('mine')}>
          Invalidate my cached answers
        </button>
        {isAdmin && (
          <button className="btn btn-danger-outline" disabled={busy} onClick={() => setConfirmAll(true)}>
            Invalidate everyone&rsquo;s
          </button>
        )}
      </div>
      <p className="muted small">Counters are gateway-wide and reset when Redis is flushed. Invalidation is instant; old entries simply stop being served and expire by TTL.</p>
      {confirmAll && (
        <ConfirmDialog title="Invalidate the whole cache?" confirmLabel="Invalidate all" danger busy={busy} onCancel={() => setConfirmAll(false)} onConfirm={() => invalidate('all')}>
          <p>Every user&rsquo;s cached answers stop being served. The next identical request goes to the provider (and costs money).</p>
        </ConfirmDialog>
      )}
      {toast}
    </>
  );
}
