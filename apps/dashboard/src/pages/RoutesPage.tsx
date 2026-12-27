import { useState, type FormEvent } from 'react';
import type { ProviderHealthDto, RouteDto } from '@gatewayx/shared';
import { useAuth } from '../auth/AuthContext';
import { Banner, ConfirmDialog, EmptyState, Field, Modal, PageHeader, Spinner, useToast } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { buildRoutePayload, MAX_ROUTE_TARGETS, moveItem, type RouteFormState } from '../lib/forms';
import { errMsg, useAsync } from '../lib/useAsync';

export function RoutesPage() {
  const { api } = useAuth();
  const routes = useAsync(() => api.listRoutes(), [api]);
  const providers = useAsync(() => api.providers(), [api]);
  const [editing, setEditing] = useState<RouteDto | 'new' | null>(null);
  const [deleting, setDeleting] = useState<RouteDto | null>(null);
  const { toast, show } = useToast();

  return (
    <>
      <PageHeader
        title="Routing and fallback"
        subtitle="An alias is a model name your clients use; its targets are tried in order, so a failing primary falls back to the next. Changes apply immediately, no restart."
        actions={
          <button className="btn btn-primary" onClick={() => setEditing('new')}>
            New alias
          </button>
        }
      />
      {routes.error && <Banner>{routes.error}</Banner>}
      {routes.loading && !routes.data ? (
        <Spinner />
      ) : routes.data && routes.data.length === 0 ? (
        <EmptyState title="No aliases yet">Without an alias, a model name goes to the provider that lists it. Create one such as &ldquo;smart&rdquo; with a fallback chain.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Alias</th>
                <th>Targets (in order)</th>
                <th>Description</th>
                <th>Updated</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {routes.data?.map((r) => (
                <tr key={r.alias} data-testid="route-row">
                  <td>
                    <code>{r.alias}</code>
                  </td>
                  <td>
                    <ol className="targets">
                      {r.targets.map((t, i) => (
                        <li key={i}>
                          <span className="muted">{t.provider}</span> / {t.model}
                        </li>
                      ))}
                    </ol>
                  </td>
                  <td className="wrap">{r.description ?? '-'}</td>
                  <td>{formatDateTime(r.updatedAt)}</td>
                  <td className="actions">
                    <button className="btn btn-small" onClick={() => setEditing(r)}>
                      Edit
                    </button>
                    <button className="btn btn-small btn-danger-outline" onClick={() => setDeleting(r)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <RouteModal
          existing={editing === 'new' ? null : editing}
          providers={providers.data ?? []}
          onClose={() => setEditing(null)}
          onSaved={(alias) => {
            setEditing(null);
            routes.reload();
            show(`Alias "${alias}" saved: live now`);
          }}
        />
      )}
      {deleting && (
        <ConfirmDialog
          title={`Delete "${deleting.alias}"?`}
          confirmLabel="Delete alias"
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={async () => {
            try {
              await api.deleteRoute(deleting.alias);
              show(`Alias "${deleting.alias}" deleted`);
            } catch (e) {
              show(errMsg(e), 'error');
            }
            setDeleting(null);
            routes.reload();
          }}
        >
          <p>
            Clients using the model name <code>{deleting.alias}</code> will stop going through this chain. If no provider lists that name, those requests will fail.
          </p>
        </ConfirmDialog>
      )}
      {toast}
    </>
  );
}

function RouteModal({ existing, providers, onClose, onSaved }: { existing: RouteDto | null; providers: ProviderHealthDto[]; onClose: () => void; onSaved: (alias: string) => void }) {
  const { api } = useAuth();
  const configured = providers.filter((p) => p.configured);
  const [f, setF] = useState<RouteFormState>(
    existing
      ? { alias: existing.alias, description: existing.description ?? '', targets: existing.targets.map((t) => ({ ...t })) }
      : { alias: '', description: '', targets: [{ provider: configured[0]?.name ?? '', model: '' }] },
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const setTarget = (i: number, patch: Partial<RouteFormState['targets'][number]>) => setF((s) => ({ ...s, targets: s.targets.map((t, k) => (k === i ? { ...t, ...patch } : t)) }));
  const modelsOf = (provider: string) => providers.find((p) => p.name === provider)?.models ?? [];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = buildRoutePayload(f);
    if (!p.ok) return setError(p.error);
    setBusy(true);
    setError(null);
    try {
      await api.putRoute(p.value.alias, p.value.body);
      onSaved(p.value.alias);
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={existing ? `Edit alias "${existing.alias}"` : 'New alias'} onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="modal-body">
          {error && <Banner>{error}</Banner>}
          <div className="form-grid">
            <Field label="Alias" htmlFor="r-alias" hint="The model name clients will send.">
              <input id="r-alias" value={f.alias} disabled={!!existing} onChange={(e) => setF({ ...f, alias: e.target.value })} autoFocus={!existing} />
            </Field>
            <Field label="Description" htmlFor="r-desc">
              <input id="r-desc" value={f.description} maxLength={200} onChange={(e) => setF({ ...f, description: e.target.value })} />
            </Field>
          </div>
          <fieldset>
            <legend>Targets, tried in this order</legend>
            {f.targets.map((t, i) => (
              <div className="target-row" key={i} data-testid="target-row">
                <span className="target-n">{i === 0 ? 'primary' : `fallback ${i}`}</span>
                <select aria-label={`Target ${i + 1} provider`} value={t.provider} onChange={(e) => setTarget(i, { provider: e.target.value })}>
                  {!t.provider && <option value="">choose...</option>}
                  {providers.map((p) => (
                    <option key={p.name} value={p.name} disabled={!p.configured && p.name !== t.provider}>
                      {p.name}
                      {p.configured ? '' : ' (not configured)'}
                    </option>
                  ))}
                  {t.provider && !providers.some((p) => p.name === t.provider) && <option value={t.provider}>{t.provider}</option>}
                </select>
                <input aria-label={`Target ${i + 1} model`} list={`models-${i}`} value={t.model} placeholder="model id" onChange={(e) => setTarget(i, { model: e.target.value })} />
                <datalist id={`models-${i}`}>
                  {modelsOf(t.provider).map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                <button type="button" className="btn btn-small" aria-label={`Move target ${i + 1} up`} disabled={i === 0} onClick={() => setF({ ...f, targets: moveItem(f.targets, i, i - 1) })}>
                  Up
                </button>
                <button type="button" className="btn btn-small" aria-label={`Move target ${i + 1} down`} disabled={i === f.targets.length - 1} onClick={() => setF({ ...f, targets: moveItem(f.targets, i, i + 1) })}>
                  Down
                </button>
                <button type="button" className="btn btn-small btn-danger-outline" aria-label={`Remove target ${i + 1}`} disabled={f.targets.length === 1} onClick={() => setF({ ...f, targets: f.targets.filter((_, k) => k !== i) })}>
                  Remove
                </button>
              </div>
            ))}
            <button type="button" className="btn btn-small" disabled={f.targets.length >= MAX_ROUTE_TARGETS} onClick={() => setF({ ...f, targets: [...f.targets, { provider: configured[0]?.name ?? '', model: '' }] })}>
              Add fallback target
            </button>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving...' : 'Save alias'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
