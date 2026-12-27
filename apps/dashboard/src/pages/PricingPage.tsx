import { useState, type FormEvent } from 'react';
import { useAuth } from '../auth/AuthContext';
import { Banner, EmptyState, Field, PageHeader, Spinner, useToast } from '../components/ui';
import { formatDateTime } from '../lib/format';
import { errMsg, useAsync } from '../lib/useAsync';

export function PricingPage() {
  const { api, user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const pricing = useAsync(() => api.listPricing(), [api]);
  const providers = useAsync(() => (isAdmin ? api.providers() : Promise.resolve([])), [api, isAdmin]);
  const [provider, setProvider] = useState('openai');
  const [model, setModel] = useState('');
  const [input, setInput] = useState('');
  const [output, setOutput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const { toast, show } = useToast();

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const i = Number(input);
    const o = Number(output);
    if (!model.trim()) return setError('Enter a model id.');
    if (input.trim() === '' || output.trim() === '' || !Number.isFinite(i) || !Number.isFinite(o) || i < 0 || o < 0) return setError('Prices must be numbers of 0 or more (USD per 1M tokens).');
    setBusy(true);
    setError(null);
    try {
      await api.putPricing({ provider, model: model.trim(), inputPer1MTokensUsd: i, outputPer1MTokensUsd: o });
      show(`Price for ${model.trim()} added`);
      setModel('');
      setInput('');
      setOutput('');
      pricing.reload();
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  const names = providers.data?.map((p) => p.name) ?? ['openai'];
  return (
    <>
      <PageHeader title="Pricing" subtitle="USD per 1,000,000 tokens. Rows are append-only: a new row applies from now on and old requests keep their old price. GatewayX ships no prices: copy them from your provider's pricing page." />
      {isAdmin && (
        <form className="card filter-bar" onSubmit={submit} aria-label="Add price">
          {error && (
            <div className="span-all">
              <Banner>{error}</Banner>
            </div>
          )}
          <Field label="Provider" htmlFor="p-provider">
            <select id="p-provider" value={provider} onChange={(e) => setProvider(e.target.value)}>
              {names.map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </Field>
          <Field label="Model" htmlFor="p-model">
            <input id="p-model" value={model} onChange={(e) => setModel(e.target.value)} />
          </Field>
          <Field label="Input / 1M tokens" htmlFor="p-in">
            <input id="p-in" inputMode="decimal" value={input} onChange={(e) => setInput(e.target.value)} />
          </Field>
          <Field label="Output / 1M tokens" htmlFor="p-out">
            <input id="p-out" inputMode="decimal" value={output} onChange={(e) => setOutput(e.target.value)} />
          </Field>
          <div className="filter-actions">
            <button className="btn btn-primary" type="submit" disabled={busy}>
              {busy ? 'Adding...' : 'Add price'}
            </button>
          </div>
        </form>
      )}
      {pricing.error && <Banner>{pricing.error}</Banner>}
      {pricing.loading && !pricing.data ? (
        <Spinner />
      ) : pricing.data && pricing.data.length === 0 ? (
        <EmptyState title="No prices yet">Without a price, requests are counted but their cost shows as unknown.</EmptyState>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Provider</th>
                <th>Model</th>
                <th className="num">Input / 1M</th>
                <th className="num">Output / 1M</th>
                <th>Effective from</th>
              </tr>
            </thead>
            <tbody>
              {pricing.data?.map((p) => (
                <tr key={p.id} data-testid="price-row">
                  <td>{p.provider}</td>
                  <td>{p.model}</td>
                  <td className="num">${p.inputPer1MTokensUsd}</td>
                  <td className="num">${p.outputPer1MTokensUsd}</td>
                  <td>{formatDateTime(p.effectiveFrom)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {toast}
    </>
  );
}
