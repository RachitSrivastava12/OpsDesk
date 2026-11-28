import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { api, ApiError, setCsrfToken, type Session } from './api.ts';

interface SessionState {
  session: Session | null;
  loading: boolean;
  /** Re-fetch the session (after login, workspace switch, settings changes...). */
  refresh: () => Promise<Session | null>;
  apply: (s: Session) => void;
  signOut: () => Promise<void>;
}

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  const apply = useCallback((s: Session) => {
    setCsrfToken(s.csrfToken);
    setSession(s);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const s = await api<Session | { authenticated: false }>('/api/auth/session');
      if (!('account' in s)) {
        setSession(null);
        return null;
      }
      apply(s);
      return s;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setSession(null);
      return null;
    } finally {
      setLoading(false);
    }
  }, [apply]);

  const signOut = useCallback(async () => {
    await api('/api/auth/logout', { method: 'POST' }).catch(() => undefined);
    setCsrfToken('');
    setSession(null);
  }, []);

  useEffect(() => {
    void refresh();
    const onUnauthorized = () => setSession(null);
    window.addEventListener('opsdesk:unauthorized', onUnauthorized);
    return () => window.removeEventListener('opsdesk:unauthorized', onUnauthorized);
  }, [refresh]);

  return <Ctx.Provider value={{ session, loading, refresh, apply, signOut }}>{children}</Ctx.Provider>;
}

export function useSession() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useSession outside provider');
  return ctx;
}
