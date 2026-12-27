import { useEffect, useState } from 'react';
import { stateFromResult } from './cloud-workbook-model.js';

// Allow several ordinary ten-second checks and one error backoff. A hidden
// window can miss a broadcast even while the native host has kept up.
const LIBRARY_CHECK_TIMEOUT_MS = 45_000;

export function useCloudLibraryRefresh({ cloud, stateRef, invoke, applyRemoteState, cloudState }) {
  const [expiredCheck, setExpiredCheck] = useState(null);

  useEffect(() => {
    let active = true;
    let lastWake = -Infinity;
    async function readState(foreground) {
      const previous = stateRef.current;
      const result = await invoke('getState', foreground ? { foreground: true } : {});
      if (!active || previous !== stateRef.current || (foreground && result?.ok === false)) return;
      const next = stateFromResult(result) || result;
      if (next && typeof next === 'object') applyRemoteState(next);
    }
    function onReturn() {
      if (window.document?.visibilityState === 'hidden') return;
      const current = stateRef.current;
      if (current.syncPaused || !['signed_in', 'unavailable'].includes(current.status)) return;
      const now = Date.now();
      if (now >= lastWake && now - lastWake < 1000) return;
      lastWake = now;
      void readState(true);
    }
    void readState(false);
    const dispose = cloud?.subscribe?.((payload) => {
      if (active) applyRemoteState(stateFromResult(payload) || payload);
    });
    window.addEventListener('focus', onReturn);
    window.addEventListener('pageshow', onReturn);
    window.addEventListener('online', onReturn);
    window.document?.addEventListener('visibilitychange', onReturn);
    return () => {
      active = false;
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('pageshow', onReturn);
      window.removeEventListener('online', onReturn);
      window.document?.removeEventListener('visibilitychange', onReturn);
      if (typeof dispose === 'function') dispose();
    };
  }, [applyRemoteState, cloud, invoke, stateRef]);

  const { lastLibraryCheckAt, status, syncPaused } = cloudState;
  useEffect(() => {
    const checkedAt = Date.parse(lastLibraryCheckAt);
    if (!Number.isFinite(checkedAt) || status !== 'signed_in' || syncPaused) return;
    const age = Date.now() - checkedAt;
    const delay = age < 0 ? 0 : Math.max(0, LIBRARY_CHECK_TIMEOUT_MS - age);
    const timer = setTimeout(() => setExpiredCheck(lastLibraryCheckAt), delay);
    return () => clearTimeout(timer);
  }, [lastLibraryCheckAt, status, syncPaused]);

  return (
    status === 'signed_in' &&
    !syncPaused &&
    !!lastLibraryCheckAt &&
    expiredCheck === lastLibraryCheckAt
  );
}
