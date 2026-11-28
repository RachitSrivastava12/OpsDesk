import { useCallback, useEffect, useRef, useState } from 'react';
import { api, errorText } from './api.ts';

/**
 * Loads `path` and optionally re-polls it. Keeps the previous data while refreshing so the UI
 * does not flash skeletons on every poll. `path = null` disables the query.
 */
export function useQuery<T>(path: string | null, opts: { poll?: number } = {}) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(Boolean(path));
  const current = useRef(path);
  current.current = path;

  const load = useCallback(async () => {
    if (!path) return;
    const controller = new AbortController();
    try {
      const result = await api<T>(path, { signal: controller.signal });
      if (current.current === path) {
        setData(result);
        setError(undefined);
      }
    } catch (e) {
      if ((e as Error).name !== 'AbortError' && current.current === path) setError(errorText(e));
    } finally {
      if (current.current === path) setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    setLoading(Boolean(path));
    setData(undefined);
    setError(undefined);
    void load();
    if (!opts.poll || !path) return;
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, opts.poll);
    return () => clearInterval(t);
  }, [path, opts.poll, load]);

  return { data, error, loading: loading && !data, reload: load };
}

export function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

export function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const on = () => setMatches(m.matches);
    m.addEventListener('change', on);
    return () => m.removeEventListener('change', on);
  }, [query]);
  return matches;
}
