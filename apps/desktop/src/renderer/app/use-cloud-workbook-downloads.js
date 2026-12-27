import { useEffect, useMemo } from 'react';
import { isRetryableAutomaticSyncFailure } from './cloud-workbook-model.js';

// A failed bridge call can return its latest library, which would otherwise
// trigger the same failed download on every render. Check once per revision,
// and revisit a retryable read even when a device sends no second notification.
function createDownloadSession(scope, setEpoch) {
  let active;
  let retry;
  let delay = 5000;
  let blocked;
  let stopped = false;
  const wake = () => setEpoch((epoch) => epoch + 1);

  function release() {
    if (retry) clearTimeout(retry.timer);
    retry = null;
    if (!stopped) wake();
  }

  function resume() {
    if (retry && retry.minimum <= Date.now()) release();
  }

  function defer(key, result) {
    const seconds = result.retryAfterSeconds;
    const hold = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
    const timer = setTimeout(release, Math.max(delay, hold));
    retry = { key, timer, minimum: Date.now() + hold };
    delay = Math.min(60000, delay * 2);
  }

  async function run(key, operation) {
    if (stopped || !scope.userId || !scope.workbookId) return;
    if (retry) {
      if (retry.key === key || Date.now() < retry.minimum) return;
      clearTimeout(retry.timer);
      retry = null;
    }
    if (active) {
      if (active.key !== key) active.checkAgain = true;
      return;
    }
    if (blocked === key) return;
    blocked = null;
    active = { key, checkAgain: false };
    try {
      const result = await operation();
      if (stopped || !result) return;
      if (result.ok) {
        delay = 5000;
      } else if (
        !result.conflict &&
        ![
          'local_workbook_changed',
          'cloud_sync_scope_changed',
          'cloud_sync_state_save_failed'
        ].includes(result.code)
      ) {
        if (isRetryableAutomaticSyncFailure(result)) defer(key, result);
        else blocked = key;
      }
    } finally {
      const checkAgain = active.checkAgain;
      active = null;
      if (checkAgain && !stopped) wake();
    }
  }

  return {
    run,
    start() {
      stopped = false;
      window.addEventListener('online', resume);
      return () => {
        stopped = true;
        window.removeEventListener('online', resume);
        if (retry) clearTimeout(retry.timer);
        retry = null;
      };
    }
  };
}

export function useCloudWorkbookDownloads(scope, enabled, setEpoch) {
  // Re-enabling automatic sync should clear any previous terminal failure.
  const downloads = useMemo(() => {
    void enabled;
    return createDownloadSession(scope, setEpoch);
  }, [scope, enabled, setEpoch]);

  useEffect(() => downloads.start(), [downloads]);
  return downloads.run;
}
