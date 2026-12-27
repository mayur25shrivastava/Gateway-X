import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { UserDto } from '@gatewayx/shared';
import { createClient, type Api } from '../api/client';

/**
 * The admin session token lives in sessionStorage: it survives a reload of the tab but not closing it, and
 * is never written to localStorage. (Any script on this origin could read it: keep the dashboard free of
 * third-party scripts.) API keys are never stored at all.
 */
const STORAGE_KEY = 'gatewayx.session';

function readStored(): string | null {
  try {
    return sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}
function writeStored(token: string | null): void {
  try {
    if (token) sessionStorage.setItem(STORAGE_KEY, token);
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable: the session just lasts until reload */
  }
}

interface AuthState {
  /** 'loading' while a stored token is being validated. */
  status: 'loading' | 'anonymous' | 'authenticated';
  user: UserDto | null;
  api: Api;
  login(email: string, password: string): Promise<void>;
  signup(email: string, password: string): Promise<void>;
  logout(): void;
  /** Set when a session ended because the server rejected the token. */
  expired: boolean;
}

const Ctx = createContext<AuthState | null>(null);

export function AuthProvider({ children, fetchImpl }: { children: ReactNode; fetchImpl?: typeof fetch }) {
  const tokenRef = useRef<string | null>(readStored());
  const [user, setUser] = useState<UserDto | null>(null);
  const [status, setStatus] = useState<AuthState['status']>(tokenRef.current ? 'loading' : 'anonymous');
  const [expired, setExpired] = useState(false);

  const end = useCallback((wasExpired: boolean) => {
    tokenRef.current = null;
    writeStored(null);
    setUser(null);
    setStatus('anonymous');
    setExpired(wasExpired);
  }, []);

  const api = useMemo(
    () => createClient({ getToken: () => tokenRef.current, onUnauthorized: () => end(true), fetchImpl }),
    [end, fetchImpl],
  );

  useEffect(() => {
    if (!tokenRef.current) return;
    let cancelled = false;
    api
      .me()
      .then((u) => {
        if (cancelled) return;
        setUser(u);
        setStatus('authenticated');
      })
      .catch(() => {
        if (!cancelled) end(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, end]);

  const accept = useCallback((r: { token: string; user: UserDto }) => {
    tokenRef.current = r.token;
    writeStored(r.token);
    setUser(r.user);
    setExpired(false);
    setStatus('authenticated');
  }, []);

  const value = useMemo<AuthState>(
    () => ({
      status,
      user,
      api,
      expired,
      login: async (email, password) => accept(await api.login(email, password)),
      signup: async (email, password) => accept(await api.signup(email, password)),
      logout: () => end(false),
    }),
    [status, user, api, expired, accept, end],
  );
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth(): AuthState {
  const v = useContext(Ctx);
  if (!v) throw new Error('useAuth must be used inside <AuthProvider>');
  return v;
}
