import {
  Bot,
  ChevronsUpDown,
  FlaskConical,
  Inbox,
  LayoutDashboard,
  LogOut,
  Menu as MenuIcon,
  Moon,
  OctagonPause,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  Plug,
  Plus,
  ScrollText,
  Settings,
  ShieldCheck,
  Sun,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { api, errorText, type Page, type Session } from '../lib/api.ts';
import { useQuery } from '../lib/hooks.ts';
import { ErrorBoundary } from '../lib/ErrorBoundary.tsx';
import { API_VERSION } from '../../../src/version.ts';
import { Link, navigate, useLocation } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { currentTheme, setTheme } from '../lib/theme.ts';
import { Avatar, cx, IconButton, Menu, MenuItem, useToast } from '../lib/ui.tsx';

const NAV: { section: string; items: { to: string; label: string; icon: LucideIcon; count?: 'approvals' | 'attention' }[] }[] = [
  {
    section: 'Operations',
    items: [
      { to: '/app/overview', label: 'Overview', icon: LayoutDashboard },
      { to: '/app/inbox', label: 'Inbox', icon: Inbox, count: 'attention' },
      { to: '/app/approvals', label: 'Approvals', icon: ShieldCheck, count: 'approvals' },
      { to: '/app/runs', label: 'Agent runs', icon: Bot },
    ],
  },
  {
    section: 'Commerce',
    items: [
      { to: '/app/customers', label: 'Customers', icon: Users },
      { to: '/app/orders', label: 'Orders', icon: Package },
    ],
  },
  {
    section: 'Workspace',
    items: [
      { to: '/app/audit', label: 'Audit log', icon: ScrollText },
      { to: '/app/integrations', label: 'Integrations', icon: Plug },
      { to: '/app/settings', label: 'Settings', icon: Settings },
    ],
  },
];

export function AppShell({ children }: { children: ReactNode }) {
  const { path } = useLocation();
  const { session, apply, signOut, refresh } = useSession();
  const toast = useToast();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('opsdesk.sidebar') === 'collapsed');
  const [drawer, setDrawer] = useState(false);
  const [theme, setThemeState] = useState(currentTheme());
  const ws = session!.activeWorkspace!;
  const pending = useQuery<Page<unknown>>('/api/approvals?status=PENDING&pageSize=1', { poll: 10_000 });
  const attention = useQuery<Page<unknown>>('/api/tickets?status=NEEDS_ATTENTION&pageSize=1', { poll: 15_000 });
  const settings = useQuery<{ settings: { aiProvider: string; paymentProvider: string } }>('/api/workspace', { poll: 30_000 });
  // API contract handshake: detects a server process started from older code than this web app.
  const health = useQuery<{ apiVersion?: number }>('/health', { poll: 60_000 });
  const apiOutdated = Boolean(health.data && health.data.apiVersion !== API_VERSION);

  // Keep the paused state fresh (another admin may press the emergency stop).
  useEffect(() => {
    const t = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => setDrawer(false), [path]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setDrawer(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const toggleCollapse = () => {
    setCollapsed((c) => {
      localStorage.setItem('opsdesk.sidebar', c ? 'expanded' : 'collapsed');
      return !c;
    });
  };
  const switchWorkspace = async (orgId: string) => {
    try {
      const s = await api<Session>('/api/auth/switch-workspace', { method: 'POST', body: { orgId } });
      apply(s);
      navigate(s.activeWorkspace?.onboardingCompleted ? '/app/overview' : '/onboarding');
    } catch (e) {
      toast({ tone: 'bad', title: 'Could not switch workspace', description: errorText(e) });
    }
  };
  const counts = { approvals: pending.data?.total ?? 0, attention: attention.data?.total ?? 0 };
  // The shell must never crash on an unexpected response: it hosts the page-level error boundary.
  const wsAi = settings.data?.settings?.aiProvider;
  const wsPay = settings.data?.settings?.paymentProvider;
  const commerce = useQuery<{ shopify: { status: string | null }; gmail: { status: string | null; ingestionConfigured?: boolean } }>('/api/integrations/status', { poll: 60_000 });
  const storeReal = commerce.data?.shopify.status === 'CONNECTED' || commerce.data?.shopify.status === 'ERROR';
  const mailReal = (commerce.data?.gmail.status === 'CONNECTED' || commerce.data?.gmail.status === 'ERROR') && Boolean(commerce.data?.gmail.ingestionConfigured);
  const isDemoWs = Boolean(session?.activeWorkspace?.isDemo);
  // Regular workspaces have no sample data and no simulated refunds: only AI and email can be "simulated".
  const simulated = Boolean(wsAi && wsPay && commerce.data) && (wsAi === 'MOCK' || !mailReal || (isDemoWs && !storeReal && wsPay === 'MOCK'));
  const parts = [
    wsAi === 'MOCK' ? 'AI decisions are simulated' : `AI uses ${wsAi === 'OPENROUTER' ? 'OpenRouter' : 'OpenAI'}`,
    ...(isDemoWs
      ? ['orders are fictional sample data', 'refunds are simulated']
      : storeReal
        ? ['orders come from Shopify', 'Shopify refunds run on test orders unless live refunds are enabled']
        : []),
    mailReal ? 'replies are sent through Gmail' : 'customer replies are recorded but not sent',
  ];

  return (
    <div className={cx('shell', collapsed && 'collapsed', drawer && 'drawer-open')}>
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <aside className="sidebar" aria-label="Primary">
        <div className="sidebar-top">
          <Menu
            label="Workspaces"
            trigger={(props) => (
              <button className="ws-trigger" {...props} aria-label={`Workspace: ${ws.name}. Switch workspace`}>
                <span className="ws-logo">{ws.name.slice(0, 1).toUpperCase()}</span>
                <span className="ws-meta grow">
                  <span className="ws-name truncate" style={{ display: 'block' }}>
                    {ws.name}
                  </span>
                  <span className="ws-role">{ws.role === 'ADMIN' ? 'Admin' : 'Viewer'}</span>
                </span>
                <ChevronsUpDown size={14} className="ws-meta subtle" aria-hidden />
              </button>
            )}
          >
            {(close) => (
              <>
                <div className="menu-label">Workspaces</div>
                {session!.workspaces.map((w) => (
                  <MenuItem
                    key={w.id}
                    active={w.id === ws.id}
                    onSelect={() => {
                      close();
                      if (w.id !== ws.id) void switchWorkspace(w.id);
                    }}
                  >
                    {w.name}
                  </MenuItem>
                ))}
                <div className="menu-sep" />
                <MenuItem
                  icon={Plus}
                  onSelect={() => {
                    close();
                    navigate('/onboarding?new=1');
                  }}
                  disabled={session!.account.isDemo}
                >
                  Create workspace
                </MenuItem>
              </>
            )}
          </Menu>
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((group) => (
            <div key={group.section}>
              <div className="nav-section">{group.section}</div>
              {group.items.map((item) => {
                const active = path === item.to || path.startsWith(item.to + '/');
                const count = item.count ? counts[item.count] : 0;
                return (
                  <Link key={item.to} to={item.to} className={cx('nav-item', active && 'active')} aria-current={active ? 'page' : undefined} title={collapsed ? item.label : undefined}>
                    <item.icon size={16} aria-hidden />
                    <span className="nav-label">{item.label}</span>
                    {count > 0 && (
                      <span className="nav-count" aria-label={`${count} ${item.count === 'approvals' ? 'pending' : 'need attention'}`}>
                        {count}
                      </span>
                    )}
                  </Link>
                );
              })}
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <Link to="/app/settings?tab=agent" className="agent-status" title={ws.agentPaused ? 'Agent paused' : 'Agent active'}>
            <span className={cx('agent-dot', ws.agentPaused && 'paused')} aria-hidden />
            <span className="agent-status-label">{ws.agentPaused ? 'Agent paused' : 'Agent active'}</span>
          </Link>
          <Menu
            label="Account"
            trigger={(props) => (
              <button className="account-trigger" {...props} aria-label="Account menu">
                <Avatar name={session!.account.name} size={26} />
                <span className="account-meta grow">
                  <span className="truncate small" style={{ display: 'block', fontWeight: 500 }}>
                    {session!.account.name}
                  </span>
                  <span className="truncate xs subtle" style={{ display: 'block' }}>
                    {session!.account.isDemo ? 'Temporary demo account' : session!.account.email}
                  </span>
                </span>
              </button>
            )}
          >
            {(close) => (
              <>
                <MenuItem
                  icon={theme === 'dark' ? Sun : Moon}
                  onSelect={() => {
                    const next = theme === 'dark' ? 'light' : 'dark';
                    setTheme(next);
                    setThemeState(next);
                    close();
                  }}
                >
                  {theme === 'dark' ? 'Light theme' : 'Dark theme'}
                </MenuItem>
                <MenuItem
                  icon={Settings}
                  onSelect={() => {
                    close();
                    navigate('/app/settings?tab=account');
                  }}
                >
                  Account settings
                </MenuItem>
                <div className="menu-sep" />
                <MenuItem
                  icon={LogOut}
                  onSelect={async () => {
                    close();
                    await signOut();
                    navigate('/');
                  }}
                >
                  Sign out
                </MenuItem>
              </>
            )}
          </Menu>
          <IconButton className="sidebar-collapse" icon={collapsed ? PanelLeftOpen : PanelLeftClose} label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'} onClick={toggleCollapse} />
        </div>
      </aside>
      <div className="drawer-backdrop" onClick={() => setDrawer(false)} aria-hidden />
      <div className="main">
        <div className="topbar">
          <IconButton icon={MenuIcon} label="Open navigation" onClick={() => setDrawer(true)} />
          <span className="ws-logo">{ws.name.slice(0, 1).toUpperCase()}</span>
          <span className="truncate" style={{ fontWeight: 600 }}>
            {ws.name}
          </span>
        </div>
        {ws.agentPaused ? (
          <div className="banner banner-paused" role="status">
            <OctagonPause size={14} aria-hidden />
            <span>
              <strong>Emergency stop is active.</strong> The agent takes no new steps and executes no tools.{' '}
              <Link to="/app/settings?tab=agent" className="link">
                Manage
              </Link>
            </span>
          </div>
        ) : simulated ? (
          <div className="banner banner-demo" role="note">
            <FlaskConical size={14} aria-hidden />
            <span>
              <strong>{ws.isDemo ? 'Demo workspace.' : wsAi === 'MOCK' ? 'Simulation mode.' : 'Partly simulated.'}</strong> {parts.join(', ').replace(/^./, (c) => c.toUpperCase())}.{' '}
              <Link to="/app/integrations" className="link">
                Integrations
              </Link>
            </span>
          </div>
        ) : null}
        {apiOutdated && (
          <div className="banner banner-paused" role="alert">
            <span>
              <strong>The OpsDesk server is running an older version than this web app.</strong> Restart the API (<code>npm start</code>) and worker (<code>npm run worker</code>) to load
              the latest code. Some pages may not work until then.
            </span>
          </div>
        )}
        <main id="main" tabIndex={-1} style={{ outline: 'none', minWidth: 0 }}>
          {/* Page-level boundary: a broken page shows a recovery panel while navigation keeps working. */}
          <ErrorBoundary scope="page" resetKey={path}>
            {children}
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}
