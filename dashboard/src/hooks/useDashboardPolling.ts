import { useCallback, useEffect, useRef, useState } from 'react';
import type { DashboardPayload } from '../types.ts';

export const POLL_INTERVAL_MS = 5000;

export interface PollingState {
  data: DashboardPayload | null;
  loading: boolean;
  refreshing: boolean;
  fetchError: string | null;
  lastUpdatedAt: number | null;
  pollCycleKey: number;
  refreshNow: () => void;
}

export function useDashboardPolling(intervalMs = POLL_INTERVAL_MS): PollingState {
  const [data, setData] = useState<DashboardPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const [pollCycleKey, setPollCycleKey] = useState(0);

  const inFlightRef = useRef<AbortController | null>(null);

  const load = useCallback(async (force = false) => {
    inFlightRef.current?.abort();
    const ac = new AbortController();
    inFlightRef.current = ac;
    setRefreshing(true);

    try {
      const url = force ? '/api/dashboard?force=1' : '/api/dashboard';
      const res = await fetch(url, {
        signal: ac.signal,
        cache: 'no-store',
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = (await res.json()) as DashboardPayload;
      setData(json);
      setFetchError(null);
      setLastUpdatedAt(Date.now());
      setPollCycleKey((k) => k + 1);
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      setFetchError(err instanceof Error ? err.message : '连接失败');
    } finally {
      if (inFlightRef.current === ac) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void load(false);
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load(false);
      }
    }, intervalMs);

    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void load(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
      inFlightRef.current?.abort();
    };
  }, [intervalMs, load]);

  const refreshNow = useCallback(() => {
    void load(true);
  }, [load]);

  return {
    data,
    loading,
    refreshing,
    fetchError,
    lastUpdatedAt,
    pollCycleKey,
    refreshNow,
  };
}
