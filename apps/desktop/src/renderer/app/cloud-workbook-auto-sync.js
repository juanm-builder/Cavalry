export const CLOUD_WORKBOOK_AUTO_SYNC_DEBOUNCE_MS = 800;
export const CLOUD_WORKBOOK_AUTO_SYNC_RETRY_MS = 5_000;
const MAX_RETRY_MS = 60_000;

function isSameTarget(left, right) {
  return !!(left && right && left.userId === right.userId && left.workbookId === right.workbookId);
}

function hasExpectedRevision(entry) {
  return Object.prototype.hasOwnProperty.call(entry || {}, 'expectedRevision');
}

function carryExpectedRevision(source, target) {
  if (
    !isSameTarget(source, target) ||
    !hasExpectedRevision(source) ||
    hasExpectedRevision(target)
  ) {
    return target;
  }
  return { ...target, expectedRevision: source.expectedRevision };
}

export function createCloudWorkbookAutoSyncScheduler({
  performSync,
  debounceMs = CLOUD_WORKBOOK_AUTO_SYNC_DEBOUNCE_MS,
  retryMs = CLOUD_WORKBOOK_AUTO_SYNC_RETRY_MS,
  now = Date.now,
  scheduleTimer = (callback, delay) => setTimeout(callback, delay),
  cancelTimer = (timer) => clearTimeout(timer),
  onStatus = () => {}
} = {}) {
  if (typeof performSync !== 'function') {
    throw new TypeError('performSync is required.');
  }

  let activeEntry = null;
  let activeAttempt = null;
  let activeGeneration = 0;
  let pendingEntry = null;
  let scheduledTimer = null;
  let scheduledPhase = '';
  let stopped = false;
  let generation = 0;
  let retryDelay = retryMs;
  let retryAfter = 0;

  function resetRetry() {
    retryDelay = retryMs;
    retryAfter = 0;
  }

  function getStatus(completion = null) {
    const target = activeEntry || pendingEntry || completion?.entry || null;
    const phase = activeEntry
      ? 'syncing'
      : pendingEntry || scheduledTimer !== null
        ? scheduledPhase === 'retrying'
          ? 'retrying'
          : 'waiting'
        : completion?.result && completion.result.ok === false
          ? 'failed'
          : 'idle';
    return {
      active: !!activeEntry,
      pending: !!pendingEntry,
      scheduled: scheduledTimer !== null,
      phase,
      userId: target?.userId || '',
      workbookId: target?.workbookId || '',
      ...(completion ? { result: completion.result } : {})
    };
  }

  function publishStatus(completion = null) {
    onStatus(getStatus(completion));
  }

  function clearScheduledTimer() {
    if (scheduledTimer === null) return;
    cancelTimer(scheduledTimer);
    scheduledTimer = null;
    scheduledPhase = '';
  }

  function schedule(delay, phase = 'waiting') {
    if (stopped || !pendingEntry) return;
    clearScheduledTimer();
    const hold = Math.max(0, retryAfter - now());
    scheduledPhase = hold ? 'retrying' : phase;
    const timer = scheduleTimer(
      () => {
        if (scheduledTimer !== timer) return;
        scheduledTimer = null;
        scheduledPhase = '';
        void startPendingSync();
      },
      Math.max(hold, Number(delay) || 0)
    );
    scheduledTimer = timer;
    publishStatus();
  }

  function startPendingSync() {
    if (stopped || activeEntry || !pendingEntry) return activeAttempt;
    activeAttempt = performPendingSync();
    return activeAttempt;
  }

  async function performPendingSync() {
    clearScheduledTimer();
    const attempt = generation;
    const entry = pendingEntry;
    pendingEntry = null;
    activeEntry = entry;
    activeGeneration = attempt;
    publishStatus();

    let result;
    try {
      result = (await performSync(entry)) || { ok: false, retry: true };
    } catch (_error) {
      result = { ok: false, retry: true };
    }

    if (activeEntry === entry) {
      activeEntry = null;
      activeAttempt = null;
    }
    if (stopped) {
      return result;
    }

    // Canceling a queue cannot abort a native write that has already started.
    // Its eventual response must not revive an old job or seed the next workbook.
    if (attempt !== generation || (pendingEntry && !isSameTarget(entry, pendingEntry))) {
      if (pendingEntry) schedule(debounceMs);
      else publishStatus({ entry, result: { ok: false, canceled: true } });
      return result;
    }
    const conflict = result.conflict === true || result.code === 'workbook_revision_conflict';
    if (!result.ok && result.retry !== false && !conflict) {
      if (pendingEntry) {
        pendingEntry = carryExpectedRevision(entry, pendingEntry);
      } else {
        pendingEntry = entry;
      }
      const seconds = result.retryAfterSeconds;
      retryAfter =
        Number.isFinite(seconds) && seconds > 0
          ? now() + Math.min(2_147_483_647, Math.ceil(seconds * 1000))
          : 0;
      schedule(retryDelay, 'retrying');
      retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2);
    } else {
      resetRetry();
      if (pendingEntry) schedule(debounceMs);
      else publishStatus({ entry, result });
    }
    return result;
  }

  function enqueue(entry) {
    if (stopped || !(entry && entry.userId && entry.workbookId && entry.workbook)) {
      return false;
    }
    const latest = pendingEntry || (activeGeneration === generation ? activeEntry : null);
    // The save effect and a simultaneous quit can deliver the same immutable
    // object. Do not repeat a write or restart its retry window.
    if (
      isSameTarget(latest, entry) &&
      latest.workbook === entry.workbook &&
      (!hasExpectedRevision(entry) || entry.expectedRevision === latest.expectedRevision)
    ) {
      return true;
    }
    if (pendingEntry && !isSameTarget(pendingEntry, entry)) resetRetry();
    const nextEntry = carryExpectedRevision(pendingEntry, { ...entry });
    pendingEntry = nextEntry;
    schedule(debounceMs, 'waiting');
    return true;
  }

  // Give the native outbox the final saved edit before Tauri tears down the
  // WebView. Never race an earlier CAS write or skip a service retry window.
  async function flush(entry) {
    if (stopped) return;
    const attempt = generation;
    if (entry) enqueue(entry);
    if (activeAttempt) await activeAttempt;
    if (stopped || attempt !== generation || !pendingEntry || scheduledPhase !== 'waiting') return;
    if (now() >= retryAfter) await startPendingSync();
  }

  function resumeRetry() {
    if (stopped || activeEntry || scheduledPhase !== 'retrying' || now() < retryAfter) return;
    void startPendingSync();
  }

  function cancelPending() {
    generation += 1;
    resetRetry();
    const canceledEntry = pendingEntry;
    pendingEntry = null;
    clearScheduledTimer();
    publishStatus(
      canceledEntry
        ? {
            entry: canceledEntry,
            result: { ok: false, code: 'cloud_sync_cancelled', canceled: true }
          }
        : null
    );
  }

  function stop() {
    stopped = true;
    pendingEntry = null;
    clearScheduledTimer();
  }

  return Object.freeze({
    cancelPending,
    enqueue,
    flush,
    getStatus,
    resumeRetry,
    hasWork: () => !!(activeEntry || pendingEntry || scheduledTimer !== null),
    stop
  });
}
