import { useState, type FormEvent } from 'react';
import type { ApiKeyDto, ApiKeyWithSecret } from '@gatewayx/shared';
import { useAuth } from '../auth/AuthContext';
import { KeySecretModal } from '../components/KeySecretModal';
import { Badge, Banner, ConfirmDialog, EmptyState, Field, Modal, PageHeader, Spinner, useToast } from '../components/ui';
import { formatDateTime, formatUsd, relativeTime } from '../lib/format';
import { buildKeyPayload, emptyKeyForm, keyToForm, type KeyFormState } from '../lib/forms';
import { errMsg, useAsync } from '../lib/useAsync';

const statusTone = { active: 'ok', revoked: 'bad', expired: 'warn' } as const;

function limitsText(k: ApiKeyDto): string {
  const parts = [k.rateLimit.rpm ? `${k.rateLimit.rpm}/min` : null, k.rateLimit.tpm ? `${k.rateLimit.tpm} tok/min` : null].filter(Boolean);
  return parts.length ? parts.join(', ') : 'none';
}

export function KeysPage() {
  const { api } = useAuth();
  const keys = useAsync(() => api.listKeys(), [api]);
  const { toast, show } = useToast();
  const [editing, setEditing] = useState<ApiKeyDto | 'new' | null>(null);
  const [rotating, setRotating] = useState<ApiKeyDto | null>(null);
  const [revoking, setRevoking] = useState<ApiKeyDto | null>(null);
  const [secret, setSecret] = useState<{ key: ApiKeyWithSecret; note?: string } | null>(null);

  return (
    <>
      <PageHeader
        title="API keys"
        subtitle="Keys your applications use to call the gateway (Authorization: Bearer gx-...)."
        actions={
          <button className="btn btn-primary" onClick={() => setEditing('new')}>
            New key
          </button>
        }
      />
      {keys.error && <Banner>{keys.error}</Banner>}
      {keys.loading && !keys.data ? (
        <Spinner />
      ) : keys.data && keys.data.length === 0 ? (
        <EmptyState title="No keys yet">Create a key, then point any OpenAI SDK at this gateway with it.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Key</th>
                <th>Status</th>
                <th>Models</th>
                <th>Budget / month</th>
                <th>Rate limit</th>
                <th>Cache</th>
                <th>Last used</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {keys.data?.map((k) => (
                <tr key={k.id} data-testid="key-row">
                  <td>
                    <strong>{k.name}</strong>
                    {k.rotatedFromId && <div className="muted small">rotated</div>}
                  </td>
                  <td>
                    <code>{k.prefix}...</code>
                  </td>
                  <td>
                    <Badge tone={statusTone[k.status]}>{k.status}</Badge>
                    {k.status === 'active' && k.expiresAt && <div className="muted small">expires {formatDateTime(k.expiresAt)}</div>}
                  </td>
                  <td className="wrap">{k.allowedModels.join(', ')}</td>
                  <td>{k.monthlyBudgetUsd === null ? 'unlimited' : formatUsd(k.monthlyBudgetUsd)}</td>
                  <td>{limitsText(k)}</td>
                  <td>{k.cacheMode}</td>
                  <td title={k.lastUsedAt ?? ''}>{relativeTime(k.lastUsedAt)}</td>
                  <td className="actions">
                    {k.status === 'active' && (
                      <>
                        <button className="btn btn-small" onClick={() => setEditing(k)}>
                          Edit
                        </button>
                        <button className="btn btn-small" onClick={() => setRotating(k)}>
                          Rotate
                        </button>
                        <button className="btn btn-small btn-danger-outline" onClick={() => setRevoking(k)}>
                          Revoke
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <KeyFormModal
          existing={editing === 'new' ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(created) => {
            setEditing(null);
            keys.reload();
            if (created) setSecret({ key: created });
            else show('Key updated');
          }}
        />
      )}
      {rotating && (
        <RotateModal
          keyRecord={rotating}
          onClose={() => setRotating(null)}
          onRotated={(fresh, grace) => {
            setRotating(null);
            keys.reload();
            setSecret({ key: fresh, note: grace > 0 ? `The old key keeps working for ${graceLabel(grace)}. Switch your clients to this one before then.` : 'The old key was revoked immediately.' });
          }}
        />
      )}
      {revoking && (
        <ConfirmDialog
          title="Revoke this key?"
          confirmLabel="Revoke key"
          danger
          onCancel={() => setRevoking(null)}
          onConfirm={async () => {
            try {
              await api.revokeKey(revoking.id);
              show(`Key "${revoking.name}" revoked`);
            } catch (e) {
              show(errMsg(e), 'error');
            }
            setRevoking(null);
            keys.reload();
          }}
        >
          <p>
            Requests using &ldquo;{revoking.name}&rdquo; (<code>{revoking.prefix}...</code>) will fail immediately with 401. This cannot be undone.
          </p>
        </ConfirmDialog>
      )}
      {secret && <KeySecretModal name={secret.key.name} secret={secret.key.key} note={secret.note} onDone={() => setSecret(null)} />}
      {toast}
    </>
  );
}

const GRACE_OPTIONS = [
  { seconds: 0, label: 'Revoke the old key now' },
  { seconds: 3600, label: 'Keep the old key for 1 hour' },
  { seconds: 86400, label: 'Keep the old key for 24 hours' },
  { seconds: 604800, label: 'Keep the old key for 7 days' },
];
const graceLabel = (s: number) => GRACE_OPTIONS.find((g) => g.seconds === s)?.label.replace('Keep the old key for ', '') ?? `${s}s`;

function RotateModal({ keyRecord, onClose, onRotated }: { keyRecord: ApiKeyDto; onClose: () => void; onRotated: (k: ApiKeyWithSecret, grace: number) => void }) {
  const { api } = useAuth();
  const [grace, setGrace] = useState(3600);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <Modal title={`Rotate "${keyRecord.name}"`} onClose={onClose}>
      <div className="modal-body">
        <p>A new key with the same settings is issued. You will see it once.</p>
        {error && <Banner>{error}</Banner>}
        <Field label="What happens to the old key?" htmlFor="grace">
          <select id="grace" value={grace} onChange={(e) => setGrace(Number(e.target.value))}>
            {GRACE_OPTIONS.map((g) => (
              <option key={g.seconds} value={g.seconds}>
                {g.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="modal-actions">
        <button className="btn" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button
          className="btn btn-primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              onRotated(await api.rotateKey(keyRecord.id, grace), grace);
            } catch (e) {
              setError(errMsg(e));
              setBusy(false);
            }
          }}
        >
          {busy ? 'Rotating...' : 'Rotate key'}
        </button>
      </div>
    </Modal>
  );
}

function KeyFormModal({ existing, onClose, onSaved }: { existing: ApiKeyDto | null; onClose: () => void; onSaved: (created: ApiKeyWithSecret | null) => void }) {
  const { api } = useAuth();
  const [f, setF] = useState<KeyFormState>(existing ? keyToForm(existing) : emptyKeyForm());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof KeyFormState>(k: K, v: KeyFormState[K]) => setF((s) => ({ ...s, [k]: v }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const p = buildKeyPayload(f);
    if (!p.ok) return setError(p.error);
    setBusy(true);
    setError(null);
    try {
      if (existing) {
        await api.updateKey(existing.id, p.value);
        onSaved(null);
      } else {
        onSaved(await api.createKey(p.value));
      }
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <Modal title={existing ? `Edit "${existing.name}"` : 'New API key'} onClose={onClose} wide>
      <form onSubmit={submit}>
        <div className="modal-body form-grid">
          {error && (
            <div className="span-2">
              <Banner>{error}</Banner>
            </div>
          )}
          <Field label="Name" htmlFor="k-name">
            <input id="k-name" value={f.name} maxLength={80} onChange={(e) => set('name', e.target.value)} autoFocus />
          </Field>
          <Field label="Allowed models" htmlFor="k-models" hint="Comma-separated: gpt-4o, gpt-*, or * for all.">
            <input id="k-models" value={f.allowedModels} onChange={(e) => set('allowedModels', e.target.value)} />
          </Field>
          <Field label="Monthly budget (USD)" htmlFor="k-budget" hint="Blank = unlimited.">
            <input id="k-budget" inputMode="decimal" value={f.monthlyBudgetUsd} onChange={(e) => set('monthlyBudgetUsd', e.target.value)} />
          </Field>
          <Field label="Cache" htmlFor="k-cache" hint="Exact: identical temperature-0 requests. Semantic also needs the gateway's semantic cache.">
            <select id="k-cache" value={f.cacheMode} onChange={(e) => set('cacheMode', e.target.value as KeyFormState['cacheMode'])}>
              <option value="exact">exact</option>
              <option value="semantic">semantic</option>
              <option value="off">off</option>
            </select>
          </Field>
          <Field label="Requests per minute" htmlFor="k-rpm" hint="Blank = unlimited.">
            <input id="k-rpm" inputMode="numeric" value={f.rpm} onChange={(e) => set('rpm', e.target.value)} />
          </Field>
          <Field label="Tokens per minute" htmlFor="k-tpm" hint="Blank = unlimited.">
            <input id="k-tpm" inputMode="numeric" value={f.tpm} onChange={(e) => set('tpm', e.target.value)} />
          </Field>
          <fieldset className="span-2">
            <legend>Guardrails (blank = gateway default)</legend>
            <div className="form-grid three">
              <Field label="PII" htmlFor="k-pii">
                <select id="k-pii" value={f.pii} onChange={(e) => set('pii', e.target.value as KeyFormState['pii'])}>
                  <option value="">default</option>
                  <option value="off">off</option>
                  <option value="redact">redact</option>
                  <option value="block">block</option>
                </select>
              </Field>
              <Field label="Prompt injection" htmlFor="k-inj">
                <select id="k-inj" value={f.injection} onChange={(e) => set('injection', e.target.value as KeyFormState['injection'])}>
                  <option value="">default</option>
                  <option value="off">off</option>
                  <option value="flag">flag</option>
                  <option value="block">block</option>
                </select>
              </Field>
              <Field label="Max output tokens" htmlFor="k-maxout">
                <input id="k-maxout" inputMode="numeric" value={f.maxOutputTokens} onChange={(e) => set('maxOutputTokens', e.target.value)} />
              </Field>
            </div>
          </fieldset>
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Saving...' : existing ? 'Save changes' : 'Create key'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
