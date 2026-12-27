import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BarChart, LineChart } from '../src/components/charts';
import { KeySecretModal } from '../src/components/KeySecretModal';
import { createClient, ApiError } from '../src/api/client';

describe('charts', () => {
  it('BarChart draws one stacked column per day and says so when empty', () => {
    const { rerender } = render(
      <BarChart label="Requests" series={[{ name: 'ok', className: 'a' }, { name: 'errors', className: 'b' }]} data={[{ label: 'd1', values: [3, 1] }, { label: 'd2', values: [0, 0] }, { label: 'd3', values: [5, 0] }]} />,
    );
    expect(screen.getByRole('img', { name: 'Requests' })).toBeInTheDocument();
    expect(screen.getAllByTestId('bar')).toHaveLength(3);
    rerender(<BarChart label="Requests" series={[]} data={[]} />);
    expect(screen.getByText('No data in this range.')).toBeInTheDocument();
  });
  it('LineChart draws a point per sample', () => {
    render(<LineChart label="Cost" seriesName="USD" format={(n) => `$${n}`} data={[{ label: 'a', value: 1 }, { label: 'b', value: 2 }]} />);
    expect(screen.getAllByTestId('point')).toHaveLength(2);
  });
});

describe('KeySecretModal', () => {
  it('shows the secret, ignores Escape, and enables Done only after the confirmation', async () => {
    const onDone = vi.fn();
    const user = userEvent.setup();
    render(<KeySecretModal name="demo" secret="gx-abc123" onDone={onDone} />);
    expect(screen.getByTestId('new-key-secret')).toHaveTextContent('gx-abc123');
    const done = screen.getByRole('button', { name: 'Done' });
    expect(done).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    await user.click(screen.getByLabelText(/I have copied the key/));
    expect(done).toBeEnabled();
    await user.click(done);
    expect(onDone).toHaveBeenCalledTimes(1);
  });
});

describe('api client', () => {
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('sends the bearer token, JSON body and query string', async () => {
    const f = vi.fn(async () => json(200, { data: [] }));
    const c = createClient({ getToken: () => 'tok', onUnauthorized: vi.fn(), fetchImpl: f as unknown as typeof fetch });
    await c.logs({ model: 'gpt-4o', limit: 50, outcome: '' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/admin/logs?model=gpt-4o&limit=50');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    await c.putRoute('a/b', { targets: [{ provider: 'openai', model: 'x' }] });
    const [url2, init2] = f.mock.calls[1] as unknown as [string, RequestInit];
    expect(url2).toBe('/admin/routes/a%2Fb');
    expect(init2.method).toBe('PUT');
  });
  it('parses OpenAI-style errors and calls onUnauthorized only for a 401 that carried a token', async () => {
    const onUnauthorized = vi.fn();
    let token: string | null = 'tok';
    const c = createClient({ getToken: () => token, onUnauthorized, fetchImpl: (async () => json(401, { error: { message: 'bad token', code: 'invalid_token' } })) as unknown as typeof fetch });
    await expect(c.me()).rejects.toMatchObject({ status: 401, message: 'bad token', code: 'invalid_token' });
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    token = null;
    await expect(c.login('a@b.c', 'x')).rejects.toBeInstanceOf(ApiError);
    expect(onUnauthorized).toHaveBeenCalledTimes(1); // wrong password at login is not "session expired"
  });
  it('maps network failures to status 0 and 204 to undefined', async () => {
    const down = createClient({ getToken: () => null, onUnauthorized: vi.fn(), fetchImpl: (async () => { throw new TypeError('x'); }) as unknown as typeof fetch });
    await expect(down.me()).rejects.toMatchObject({ status: 0, code: 'network_error' });
    const nc = createClient({ getToken: () => null, onUnauthorized: vi.fn(), fetchImpl: (async () => new Response(null, { status: 204 })) as unknown as typeof fetch });
    await expect(nc.deleteRoute('x')).resolves.toBeUndefined();
  });
  it('falls back to a generic message for non-JSON error bodies', async () => {
    const c = createClient({ getToken: () => null, onUnauthorized: vi.fn(), fetchImpl: (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch });
    await expect(c.me()).rejects.toMatchObject({ status: 502, message: 'Request failed (HTTP 502)' });
  });
});
