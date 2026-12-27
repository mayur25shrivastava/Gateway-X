import type { ReactNode } from 'react';
import { BrowserRouter, MemoryRouter, NavLink, Navigate, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { Banner, Spinner } from './components/ui';
import { KeysPage } from './pages/KeysPage';
import { LoginPage } from './pages/LoginPage';
import { LogsPage } from './pages/LogsPage';
import { PricingPage } from './pages/PricingPage';
import { ProvidersPage } from './pages/ProvidersPage';
import { RoutesPage } from './pages/RoutesPage';
import { UsagePage } from './pages/UsagePage';

function RequireAuth() {
  const { status } = useAuth();
  const location = useLocation();
  if (status === 'loading') return <div className="center-screen"><Spinner label="Checking your session" /></div>;
  if (status === 'anonymous') return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <Shell />;
}

/** Pages that call admin-only endpoints. The API enforces this too; this just avoids a wall of 403s. */
function RequireAdmin({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  if (user?.role !== 'admin') {
    return (
      <Banner kind="warn">This page needs the administrator role. Your account is a regular member; ask an administrator.</Banner>
    );
  }
  return <>{children}</>;
}

function Shell() {
  const { user, logout } = useAuth();
  const admin = user?.role === 'admin';
  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true" />
          GatewayX
        </div>
        <nav aria-label="Main">
          <NavLink to="/keys">API keys</NavLink>
          <NavLink to="/usage">Usage and cost</NavLink>
          <NavLink to="/logs">Request logs</NavLink>
          <NavLink to="/pricing">Pricing</NavLink>
          {admin && <NavLink to="/providers">Providers and cache</NavLink>}
          {admin && <NavLink to="/routes">Routing</NavLink>}
        </nav>
        <div className="sidebar-foot">
          <div className="who" title={user?.email}>
            <span className="who-email">{user?.email}</span>
            <span className="muted small">{user?.role}</span>
          </div>
          <button className="btn btn-small" onClick={logout}>
            Sign out
          </button>
        </div>
      </aside>
      <main className="content">
        <Outlet />
      </main>
    </div>
  );
}

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route element={<RequireAuth />}>
        <Route path="/keys" element={<KeysPage />} />
        <Route path="/usage" element={<UsagePage />} />
        <Route path="/logs" element={<LogsPage />} />
        <Route path="/pricing" element={<PricingPage />} />
        <Route path="/providers" element={<RequireAdmin><ProvidersPage /></RequireAdmin>} />
        <Route path="/routes" element={<RequireAdmin><RoutesPage /></RequireAdmin>} />
        <Route path="/" element={<Navigate to="/keys" replace />} />
        <Route path="*" element={<Banner kind="info">Page not found.</Banner>} />
      </Route>
    </Routes>
  );
}

export function App() {
  return (
    <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AuthProvider>
        <AppRoutes />
      </AuthProvider>
    </BrowserRouter>
  );
}

/** Same app on an in-memory router with an injectable fetch: used by the tests. */
export function TestApp({ fetchImpl, initialPath = '/' }: { fetchImpl: typeof fetch; initialPath?: string }) {
  return (
    <MemoryRouter initialEntries={[initialPath]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AuthProvider fetchImpl={fetchImpl}>
        <AppRoutes />
      </AuthProvider>
    </MemoryRouter>
  );
}
