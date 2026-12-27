import { useState, type FormEvent } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { Banner } from '../components/ui';
import { errMsg } from '../lib/useAsync';

export function LoginPage() {
  const { status, login, signup, expired } = useAuth();
  const location = useLocation();
  const [mode, setMode] = useState<'login' | 'signup'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (status === 'authenticated') return <Navigate to={(location.state as { from?: string } | null)?.from ?? '/keys'} replace />;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await (mode === 'login' ? login(email, password) : signup(email, password));
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login-shell">
      <form className="card login-card" onSubmit={submit} aria-label={mode === 'login' ? 'Sign in' : 'Create account'}>
        <div className="brand brand-large">
          <span className="brand-mark" aria-hidden="true" />
          GatewayX
        </div>
        <h1>{mode === 'login' ? 'Sign in' : 'Create account'}</h1>
        {expired && mode === 'login' && <Banner kind="info">Your session has ended. Please sign in again.</Banner>}
        {mode === 'signup' && <Banner kind="info">The very first account becomes the administrator. After that, signup works only if the gateway allows it (ALLOW_SIGNUP).</Banner>}
        {error && <Banner>{error}</Banner>}
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'signup' ? 8 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
          {mode === 'signup' && <small className="muted">At least 8 characters.</small>}
        </div>
        <button className="btn btn-primary btn-block" type="submit" disabled={busy}>
          {busy ? 'Please wait...' : mode === 'login' ? 'Sign in' : 'Create account'}
        </button>
        <button type="button" className="link-button" onClick={() => { setMode(mode === 'login' ? 'signup' : 'login'); setError(null); }}>
          {mode === 'login' ? 'First time here? Create the admin account' : 'Back to sign in'}
        </button>
      </form>
    </main>
  );
}
