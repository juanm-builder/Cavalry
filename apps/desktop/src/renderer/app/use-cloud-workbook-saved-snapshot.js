import { useEffect, useRef } from 'react';
import { equalJsonValues } from '../../shared/equal-json-values.js';
import {
  readCloudWorkbookAutoSyncPreference,
  readCloudWorkbookSyncState
} from './cloud-workbook-sync-state.js';
import { asString } from './cloud-workbook-model.js';

// A local save may finish before the host returns its durable revision.
// Preserve only the latest *saved* snapshot for this connection. Never infer
// an edit from an initial render, a merged copy, or a different workbook.
export function useCloudWorkbookSavedSnapshot({
  cloudState,
  savedWorkbookSyncRef,
  recoveryHandoff,
  pendingOperationRef,
  stateRef,
  workbook,
  localSaveSequence,
  localSaveWasClean,
  accountChangePending,
  syncAnchorHydrated,
  pendingSaveAcknowledgement,
  resolvedSyncStorage,
  suppressNextAutoSyncRef,
  autoSyncSchedulerRef
}) {
  const sequence = Math.max(0, Number(localSaveSequence) || 0);
  const previous = useRef(sequence);
  const resumed = useRef(null);
  const deferred = useRef(null);
  const handedOff = useRef(null);
  const userId = asString(cloudState.user?.id);
  const workbookId = asString(workbook?.id);
  const session = cloudState.sessionGeneration;
  const environment = cloudState.cloudEnvironment;
  const signedIn = cloudState.status === 'signed_in';

  useEffect(() => {
    if (!savedWorkbookSyncRef) return;
    const eligibleAnchor = (latest) => {
      if (
        !userId ||
        !signedIn ||
        !workbookId ||
        latest.id !== workbookId ||
        stateRef.current.user?.id !== userId ||
        stateRef.current.sessionGeneration !== session ||
        stateRef.current.status !== 'signed_in' ||
        stateRef.current.cloudEnvironment !== environment ||
        !syncAnchorHydrated ||
        accountChangePending ||
        pendingSaveAcknowledgement ||
        pendingOperationRef.current ||
        suppressNextAutoSyncRef.current?.workbook === latest ||
        !readCloudWorkbookAutoSyncPreference(resolvedSyncStorage, userId, workbookId)
      )
        return;
      const anchor = readCloudWorkbookSyncState(resolvedSyncStorage, userId, workbookId);
      return !anchor.remoteDeleted && !anchor.conflict ? anchor : null;
    };
    const capture = (latest) => {
      const anchor = eligibleAnchor(latest);
      if (!anchor?.baseWorkbook || !anchor.baseRevision || anchor.baseRevision !== anchor.revision)
        return;
      return {
        accountId: userId,
        cloudEnvironment: environment,
        baseRevision: anchor.baseRevision
      };
    };
    const flush = async (latest, changed) => {
      const scheduler = autoSyncSchedulerRef.current;
      if (!scheduler || !eligibleAnchor(latest)) return;
      // The save effect may be batched until after quit has handed this
      // exact snapshot to the native outbox. It must not schedule it again.
      handedOff.current = latest;
      if (!changed && !scheduler.hasWork()) return;
      let timeout;
      try {
        await Promise.race([
          scheduler.flush(changed ? { userId, workbookId, workbook: latest } : undefined),
          new Promise((resolve) => {
            timeout = setTimeout(resolve, 1500);
          })
        ]);
      } catch {
        // Local storage has already confirmed the save. An offline iCloud
        // library must not turn a successful local quit into a save failure.
      } finally {
        clearTimeout(timeout);
      }
    };
    const handoff = { capture, flush };
    savedWorkbookSyncRef.current = handoff;
    return () => {
      if (savedWorkbookSyncRef.current === handoff) savedWorkbookSyncRef.current = null;
    };
  }, [
    accountChangePending,
    autoSyncSchedulerRef,
    environment,
    savedWorkbookSyncRef,
    pendingOperationRef,
    pendingSaveAcknowledgement,
    resolvedSyncStorage,
    session,
    signedIn,
    stateRef,
    suppressNextAutoSyncRef,
    syncAnchorHydrated,
    userId,
    workbookId
  ]);

  useEffect(() => {
    const saved = sequence > previous.current && handedOff.current !== workbook;
    if (sequence > previous.current || handedOff.current !== workbook) handedOff.current = null;
    previous.current = sequence;
    const suppressed = suppressNextAutoSyncRef.current;
    const fromMerge = suppressed?.workbook === workbook && suppressed?.workbookId === workbookId;
    if (saved && fromMerge) suppressNextAutoSyncRef.current = null;
    // A first edit can finish before the host returns its initial Apple
    // Account. Hold only this workbook until that identity is verified.
    if (cloudState.status === 'initializing' && !userId && !fromMerge) {
      if (saved) deferred.current = { awaitingAccount: true, workbook };
      return;
    }

    if (
      !signedIn ||
      !workbookId ||
      !userId ||
      accountChangePending ||
      fromMerge ||
      pendingSaveAcknowledgement
    ) {
      deferred.current = null;
      return;
    }
    if (saved || (deferred.current?.awaitingAccount && deferred.current.workbook === workbook)) {
      deferred.current = { userId, workbookId, session, environment, workbook };
    }
    // A quit may interrupt submission after the local file is committed.
    // Resume just that indexed edit on the matching confirmed branch. Newer
    // remote copies, pending native writes and missing records have their own
    // reconciliation paths in the controller.
    if (syncAnchorHydrated && recoveryHandoff && resumed.current !== recoveryHandoff) {
      const remote = cloudState.workbooks.find((item) => item.id === workbookId);
      const anchor = readCloudWorkbookSyncState(resolvedSyncStorage, userId, workbookId);
      if (
        remote &&
        !remote.pending &&
        !cloudState.error &&
        remote.revision >= anchor.baseRevision
      ) {
        resumed.current = recoveryHandoff;
      }
      if (
        recoveryHandoff.accountId === userId &&
        recoveryHandoff.cloudEnvironment === environment &&
        recoveryHandoff.baseRevision === anchor.baseRevision &&
        anchor.baseWorkbook &&
        anchor.revision === anchor.baseRevision &&
        remote?.revision === anchor.baseRevision &&
        !remote.pending &&
        !remote.conflict &&
        !cloudState.error &&
        !autoSyncSchedulerRef.current?.hasWork()
      ) {
        deferred.current = { userId, workbookId, session, environment, workbook };
      }
    }
    const snapshot = deferred.current;
    if (!snapshot) return;
    if (
      snapshot.userId !== userId ||
      snapshot.workbookId !== workbookId ||
      snapshot.session !== session ||
      snapshot.environment !== environment ||
      snapshot.workbook !== workbook
    ) {
      deferred.current = null;
      return;
    }
    if (!syncAnchorHydrated) return;
    deferred.current = null;
    if (!readCloudWorkbookAutoSyncPreference(resolvedSyncStorage, userId, workbookId)) return;
    const anchor = readCloudWorkbookSyncState(resolvedSyncStorage, userId, workbookId);
    if (anchor.remoteDeleted || anchor.conflict) return;
    // Open File also makes a local recovery save of a clean workbook. Avoid
    // creating another iCloud revision for an already acknowledged copy.
    // An undo still needs to supersede any queued or in-flight edit.
    const scheduler = autoSyncSchedulerRef.current;
    const remote = cloudState.workbooks.find((item) => item.id === workbookId);
    if (
      localSaveWasClean &&
      anchor.baseWorkbook &&
      anchor.baseRevision &&
      anchor.baseRevision === anchor.revision &&
      remote?.revision === anchor.baseRevision &&
      !remote.pending &&
      !remote.conflict &&
      !cloudState.error &&
      !recoveryHandoff &&
      !pendingOperationRef.current &&
      !scheduler?.hasWork() &&
      anchor.baseWorkbook.updatedAt === workbook.updatedAt &&
      equalJsonValues(anchor.baseWorkbook, workbook)
    )
      return;
    scheduler?.enqueue({ userId, workbookId, workbook });
  }, [
    accountChangePending,
    autoSyncSchedulerRef,
    environment,
    cloudState.status,
    cloudState.workbooks,
    cloudState.error,
    localSaveWasClean,
    recoveryHandoff,
    pendingOperationRef,
    pendingSaveAcknowledgement,
    resolvedSyncStorage,
    sequence,
    session,
    signedIn,
    suppressNextAutoSyncRef,
    syncAnchorHydrated,
    userId,
    workbook,
    workbookId
  ]);
}
