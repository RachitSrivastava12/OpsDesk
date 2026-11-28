import { Compass, Loader2 } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { AppShell } from './pages/AppShell.tsx';
import { ApprovalsPage } from './pages/Approvals.tsx';
import { AuditPage } from './pages/Audit.tsx';
import { LoginPage, RegisterPage } from './pages/Auth.tsx';
import { CustomerDetailPage, CustomersPage } from './pages/Customers.tsx';
import { InboxPage } from './pages/Inbox.tsx';
import { IntegrationsPage } from './pages/Integrations.tsx';
import { LandingPage } from './pages/Landing.tsx';
import { OnboardingPage } from './pages/Onboarding.tsx';
import { OrderDetailPage, OrdersPage } from './pages/Orders.tsx';
import { OverviewPage } from './pages/Overview.tsx';
import { RunDetailPage, RunsPage } from './pages/Runs.tsx';
import { SettingsPage } from './pages/Settings.tsx';
import { Link, match, navigate, useLocation } from './lib/router.tsx';
import { useSession } from './lib/session.tsx';
import { Button, EmptyState } from './lib/ui.tsx';

const TITLES: [string, string][] = [
  ['/app/overview', 'Overview'],
  ['/app/inbox', 'Inbox'],
  ['/app/runs', 'Agent runs'],
  ['/app/approvals', 'Approvals'],
  ['/app/customers', 'Customers'],
  ['/app/orders', 'Orders'],
  ['/app/audit', 'Audit log'],
  ['/app/integrations', 'Integrations'],
  ['/app/settings', 'Settings'],
  ['/login', 'Sign in'],
  ['/register', 'Create account'],
  ['/onboarding', 'Set up your workspace'],
];

function Redirect({ to }: { to: string }) {
  useEffect(() => navigate(to, { replace: true }), [to]);
  return null;
}

function FullPageLoader() {
  return (
    <div style={{ minHeight: '100vh', display: 'grid', placeItems: 'center' }} aria-busy="true">
      <Loader2 className="spin" size={20} aria-label="Loading" />
    </div>
  );
}

function NotFound() {
  return (
    <div style={{ minHeight: '60vh', display: 'grid', placeItems: 'center' }}>
      <EmptyState
        icon={Compass}
        title="Page not found"
        description="The page you are looking for does not exist or has moved."
        action={
          <Link to="/">
            <Button>Go home</Button>
          </Link>
        }
      />
    </div>
  );
}

function appRoute(path: string): ReactNode {
  const routes: [string, (p: Record<string, string>) => ReactNode][] = [
    ['/app/overview', () => <OverviewPage />],
    ['/app/inbox', () => <InboxPage />],
    ['/app/inbox/:id', (p) => <InboxPage ticketId={p.id} />],
    ['/app/runs', () => <RunsPage />],
    ['/app/runs/:id', (p) => <RunDetailPage id={p.id!} />],
    ['/app/approvals', () => <ApprovalsPage />],
    ['/app/customers', () => <CustomersPage />],
    ['/app/customers/:id', (p) => <CustomerDetailPage id={p.id!} />],
    ['/app/orders', () => <OrdersPage />],
    ['/app/orders/:id', (p) => <OrderDetailPage id={p.id!} />],
    ['/app/audit', () => <AuditPage />],
    ['/app/integrations', () => <IntegrationsPage />],
    ['/app/settings', () => <SettingsPage />],
  ];
  for (const [pattern, render] of routes) {
    const params = match(pattern, path);
    if (params) return render(params);
  }
  return <NotFound />;
}

export function App() {
  const { path } = useLocation();
  const { session, loading } = useSession();

  useEffect(() => {
    const title = TITLES.find(([p]) => path.startsWith(p))?.[1];
    document.title = title ? `${title} · OpsDesk` : 'OpsDesk · AI operations for e-commerce support';
  }, [path]);

  if (path === '/') return <LandingPage />;
  if (loading) return <FullPageLoader />;

  if (path === '/login' || path === '/register') {
    if (session) return <Redirect to={session.activeWorkspace?.onboardingCompleted ? '/app/overview' : '/onboarding'} />;
    return path === '/login' ? <LoginPage /> : <RegisterPage />;
  }

  if (path === '/onboarding') {
    if (!session) return <Redirect to="/login" />;
    return <OnboardingPage />;
  }

  if (path === '/app' || path.startsWith('/app/')) {
    if (!session) return <Redirect to={`/login?next=${encodeURIComponent(path)}`} />;
    // OAuth providers return to /app/integrations; during setup that result belongs to onboarding.
    if (!session.activeWorkspace || !session.activeWorkspace.onboardingCompleted) return <Redirect to={`/onboarding${path === '/app/integrations' ? location.search : ''}`} />;
    if (path === '/app' || path === '/app/') return <Redirect to="/app/overview" />;
    return <AppShell>{appRoute(path)}</AppShell>;
  }

  return <NotFound />;
}
