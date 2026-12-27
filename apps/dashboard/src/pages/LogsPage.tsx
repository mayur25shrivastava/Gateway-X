import { useEffect, useState } from 'react';
import type { RequestLogDto } from '@gatewayx/shared';
import { useAuth } from '../auth/AuthContext';
import { Badge, Banner, EmptyState, PageHeader, Spinner } from '../components/ui';
import { formatDateTime, formatMs, formatUsd } from '../lib/format';
import { errMsg, useAsync } from '../lib/useAsync';

const OUTCOMES = ['ok', 'error', 'aborted', 'rate_limited', 'over_budget'];
const CACHE = ['HIT_EXACT', 'HIT_SEMANTIC', 'MISS', 'BYPASS'];
const outcomeTone = { ok: 'ok', error: 'bad', aborted: 'warn', rate_limited: 'warn', over_budget: 'warn' } as const;

interface Filters {
  keyId: string;
  model: string;
  outcome: string;
  cacheStatus: string;
  from: string;
  to: string;
}
const NO_FILTERS: Filters = { keyId: '', model: '', outcome: '', cacheStatus: '', from: '', to: '' };

/** <input type="datetime-local"> gives local time without a zone: convert to the ISO instant the API wants. */
export const localToIso = (v: string): string | undefined => (v ? new Date(v).toISOString() : undefined);

export function LogsPage() {
  const { api } = useAuth();
  const keys = useAsync(() => api.listKeys(), [api]);
  const [draft, setDraft] = useState<Filters>(NO_FILTERS);
  const [applied, setApplied] = useState<Filters>(NO_FILTERS);
  const [rows, setRows] = useState<RequestLogDto[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);

  const query = (f: Filters, c?: string) => ({
    keyId: f.keyId || undefined,
    model: f.model.trim() || undefined,
    outcome: f.outcome || undefined,
    cacheStatus: f.cacheStatus || undefined,
    from: localToIso(f.from),
    to: localToIso(f.to),
    limit: 50,
    cursor: c,
  });

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    api
      .logs(query(applied))
      .then((r) => {
        if (!live) return;
        setRows(r.data);
        setCursor(r.nextCursor);
      })
      .catch((e) => live && setError(errMsg(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, applied]);

  const loadMore = async () => {
    if (!cursor) return;
    setMore(true);
    try {
      const r = await api.logs(query(applied, cursor));
      setRows((prev) => [...prev, ...r.data]);
      setCursor(r.nextCursor);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setMore(false);
    }
  };

  const keyName = (id: string) => keys.data?.find((k) => k.id === id)?.name ?? id.slice(0, 8);
  const set = (k: keyof Filters, v: string) => setDraft((d) => ({ ...d, [k]: v }));

  return (
    <>
      <PageHeader title="Request logs" subtitle="Metadata only: prompts and responses are never stored. Entries expire after the retention period." />
      <form
        className="card filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          setApplied(draft);
        }}
        aria-label="Log filters"
      >
        <label>
          Key
          <select value={draft.keyId} onChange={(e) => set('keyId', e.target.value)}>
            <option value="">All</option>
            {keys.data?.map((k) => (
              <option key={k.id} value={k.id}>
                {k.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Model
          <input value={draft.model} placeholder="exact name" onChange={(e) => set('model', e.target.value)} />
        </label>
        <label>
          Outcome
          <select value={draft.outcome} onChange={(e) => set('outcome', e.target.value)}>
            <option value="">All</option>
            {OUTCOMES.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <label>
          Cache
          <select value={draft.cacheStatus} onChange={(e) => set('cacheStatus', e.target.value)}>
            <option value="">All</option>
            {CACHE.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <label>
          From
          <input type="datetime-local" value={draft.from} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label>
          To
          <input type="datetime-local" value={draft.to} onChange={(e) => set('to', e.target.value)} />
        </label>
        <div className="filter-actions">
          <button className="btn btn-primary" type="submit">
            Apply
          </button>
          <button
            className="btn"
            type="button"
            onClick={() => {
              setDraft(NO_FILTERS);
              setApplied(NO_FILTERS);
            }}
          >
            Reset
          </button>
        </div>
      </form>

      {error && <Banner>{error}</Banner>}
      {loading ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <EmptyState title="No matching requests" />
      ) : (
        <>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Key</th>
                  <th>Model</th>
                  <th>Provider</th>
                  <th>Outcome</th>
                  <th>Cache</th>
                  <th className="num">Tokens</th>
                  <th className="num">Cost</th>
                  <th className="num">Latency</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((l) => (
                  <LogRow key={l.id} l={l} keyName={keyName(l.apiKeyId)} open={open === l.id} toggle={() => setOpen(open === l.id ? null : l.id)} />
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span className="muted">{rows.length} shown</span>
            {cursor ? (
              <button className="btn" onClick={loadMore} disabled={more}>
                {more ? 'Loading...' : 'Load more'}
              </button>
            ) : (
              <span className="muted">End of results</span>
            )}
          </div>
        </>
      )}
    </>
  );
}

function LogRow({ l, keyName, open, toggle }: { l: RequestLogDto; keyName: string; open: boolean; toggle: () => void }) {
  return (
    <>
      <tr className="clickable" data-testid="log-row" onClick={toggle} tabIndex={0} onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle())} aria-expanded={open}>
        <td title={l.createdAt}>{formatDateTime(l.createdAt)}</td>
        <td>{keyName}</td>
        <td>
          {l.model}
          {l.stream && <span className="muted small"> stream</span>}
        </td>
        <td>{l.provider ?? '-'}</td>
        <td>
          <Badge tone={outcomeTone[l.outcome]}>{l.outcome}</Badge> <span className="muted small">{l.status}</span>
        </td>
        <td>{l.cacheStatus ?? '-'}</td>
        <td className="num">{l.inputTokens + l.outputTokens}</td>
        <td className="num">{formatUsd(l.costUsd)}</td>
        <td className="num">{formatMs(l.latencyMs)}</td>
      </tr>
      {open && (
        <tr className="detail">
          <td colSpan={9}>
            <dl className="detail-grid">
              <dt>Request ID</dt>
              <dd>
                <code>{l.requestId}</code>
              </dd>
              <dt>Error code</dt>
              <dd>{l.errorCode ?? '-'}</dd>
              <dt>Attempts</dt>
              <dd>{l.attempts}</dd>
              <dt>Time to first byte</dt>
              <dd>{formatMs(l.ttfbMs)}</dd>
              <dt>Input / output tokens</dt>
              <dd>
                {l.inputTokens} / {l.outputTokens} ({l.usageSource})
              </dd>
            </dl>
          </td>
        </tr>
      )}
    </>
  );
}
