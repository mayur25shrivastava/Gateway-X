import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { TestApp } from '../src/App';

type User = { id: string; email: string; role: 'admin' | 'member'; createdAt: string };
const user = (role: User['role']): User => ({ id: 'u1', email: `${role}@x.io`, role, createdAt: '2026-01-01T00:00:00Z' });
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function fakeApi(role: User['role'], calls: string[] = []) {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    if (url === '/admin/auth/login') return json(200, { token: 't1', tokenType: 'Bearer', expiresInSeconds: 3600, user: user(role) });
    if (url === '/admin/auth/me') return json(200, user(role));
    if (url === '/admin/keys') return json(200, { data: [] });
    if (url.startsWith('/admin/routes')) return json(200, { data: [] });
    if (url.startsWith('/admin/providers')) return json(200, { data: [] });
    if (url.startsWith('/admin/cache/stats')) return json(200, { hitsExact: 0, hitsSemantic: 0, misses: 0, stores: 0, errors: 0, embedCalls: 0, hitRate: null });
    return json(404, { error: { message: 'nope' } });
  }) as unknown as typeof fetch;
}

async function signIn(u: ReturnType<typeof userEvent.setup>) {
  await u.type(screen.getByLabelText('Email'), 'a@b.co');
  await u.type(screen.getByLabelText('Password'), 'secret-pass');
  await u.click(screen.getByRole('button', { name: 'Sign in' }));
}

describe('auth gating', () => {
  it('anonymous visitors are sent to the login page and never hit protected endpoints', async () => {
    const calls: string[] = [];
    render(<TestApp fetchImpl={fakeApi('admin', calls)} initialPath="/keys" />);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(calls).toEqual([]);
  });

  it('signing in stores the token in sessionStorage only, and shows the admin links to admins', async () => {
    const u = userEvent.setup();
    render(<TestApp fetchImpl={fakeApi('admin')} initialPath="/keys" />);
    await signIn(u);
    expect(await screen.findByRole('heading', { name: 'API keys' })).toBeInTheDocument();
    expect(sessionStorage.getItem('gatewayx.session')).toBe('t1');
    expect(localStorage.length).toBe(0);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).toHaveTextContent('Routing');
    expect(nav).toHaveTextContent('Providers and cache');
  });

  it('members get no admin links and a clear message on a direct visit to an admin page', async () => {
    const u = userEvent.setup();
    render(<TestApp fetchImpl={fakeApi('member')} initialPath="/routes" />);
    await signIn(u);
    expect(await screen.findByText(/needs the administrator role/)).toBeInTheDocument();
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(nav).not.toHaveTextContent('Routing');
    expect(nav).not.toHaveTextContent('Providers and cache');
  });

  it('a stored token the server rejects is dropped on boot', async () => {
    sessionStorage.setItem('gatewayx.session', 'stale');
    const f = (async (url: RequestInfo | URL) => (String(url) === '/admin/auth/me' ? json(401, { error: { message: 'expired' } }) : json(404, {}))) as unknown as typeof fetch;
    render(<TestApp fetchImpl={f} initialPath="/keys" />);
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    await waitFor(() => expect(sessionStorage.getItem('gatewayx.session')).toBeNull());
  });

  it('sign out clears the session', async () => {
    const u = userEvent.setup();
    render(<TestApp fetchImpl={fakeApi('admin')} initialPath="/keys" />);
    await signIn(u);
    await u.click(await screen.findByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument();
    expect(sessionStorage.getItem('gatewayx.session')).toBeNull();
  });
});
