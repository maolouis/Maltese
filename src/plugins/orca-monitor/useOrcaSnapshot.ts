// Orca 快照轮询：页面不可见时不请求；失败保留上一次快照并记录失败时间。

import { useCallback, useEffect, useRef, useState } from "react";
import { fetchOrcaSnapshot, POLL_INTERVAL_MS } from "./orcaClient";
import type { OrcaSnapshot } from "./types";

export interface OrcaSnapshotState {
  snapshot: OrcaSnapshot | null;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  errorAt: number | null;
}

export const initialSnapshotState: OrcaSnapshotState = {
  snapshot: null,
  loading: false,
  refreshing: false,
  error: null,
  errorAt: null,
};

export function applySnapshotSuccess(
  state: OrcaSnapshotState,
  snapshot: OrcaSnapshot,
): OrcaSnapshotState {
  return {
    ...state,
    snapshot,
    loading: false,
    refreshing: false,
    error: null,
    errorAt: null,
  };
}

export function applySnapshotFailure(
  state: OrcaSnapshotState,
  message: string,
  errorAt: number,
): OrcaSnapshotState {
  return {
    ...state,
    loading: false,
    refreshing: false,
    error: message,
    errorAt,
  };
}

export function shouldPollNow(hidden: boolean): boolean {
  return !hidden;
}

export function useOrcaSnapshot(enabled = true) {
  const [state, setState] = useState<OrcaSnapshotState>(initialSnapshotState);
  const inFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(
    async (refresh: boolean) => {
      if (!enabled || inFlight.current) return;
      if (typeof document !== "undefined" && document.hidden) return;
      inFlight.current = true;
      setState((previous) =>
        refresh
          ? { ...previous, refreshing: true }
          : { ...previous, loading: previous.snapshot === null },
      );
      try {
        const snapshot = await fetchOrcaSnapshot(refresh);
        if (!mounted.current) return;
        setState((previous) => applySnapshotSuccess(previous, snapshot));
      } catch (error) {
        if (!mounted.current) return;
        const message = error instanceof Error ? error.message : String(error);
        setState((previous) => applySnapshotFailure(previous, message, Date.now()));
      } finally {
        inFlight.current = false;
      }
    },
    [enabled],
  );

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    const tick = () => {
      if (!disposed && shouldPollNow(document.hidden)) void load(false);
    };
    tick();
    const timer = window.setInterval(tick, POLL_INTERVAL_MS);
    const onVisibility = () => {
      if (!document.hidden) tick();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, load]);

  const refresh = useCallback(() => {
    void load(true);
  }, [load]);

  return { ...state, refresh };
}
