import { useEffect } from 'react';
import {
  describeWorkbookConflicts,
  hasUnverifiedTransactionLoss,
  mergeWorkbookSnapshots,
  shouldRefreshWorkbookConflictReview
} from '@cavalry/finance-core';

import {
  readCloudWorkbookSyncState,
  writeCloudWorkbookSyncState
} from './cloud-workbook-sync-state.js';
import {
  asObject,
  asRevision,
  cloudRevisionRegressed,
  isQueuedDownload,
  asString,
  stateFromResult
} from './cloud-workbook-model.js';

/**
 * Owns the two passive conflict-recovery protocols: upgrading reviews written
 * by older builds and adopting a resolution completed on another device.
 * Keeping these effects together makes their shared in-flight guards explicit
 * without expanding the main workbook controller.
 */
export function useCloudWorkbookConflictEffects({
  applyRemoteState,
  autoSyncEnabled,
  syncAnchorHydrated,
  autoSyncSchedulerRef,
  clearSharedConflictNotice,
  cloudState,
  cloudUserId,
  conflictedWorkbookIds,
  conflictNoticePublicationRef,
  conflictReviewInFlightRef,
  invoke,
  localConflictNoticeRef,
  localWorkbookId,
  pendingOperationRef,
  persistMergedWorkbook,
  persistSyncState,
  publishConflictReport,
  reconcileWorkbookBranches,
  resolvedConflictAdoptionRef,
  resolvedSyncStorage,
  setLocalConflictNotice,
  setUiState,
  updateWorkbookConflict,
  workbookRef
}) {
  useEffect(() => {
    if (
      !syncAnchorHydrated ||
      !autoSyncEnabled ||
      cloudState.status !== 'signed_in' ||
      !cloudUserId ||
      !localWorkbookId ||
      !conflictedWorkbookIds.has(localWorkbookId) ||
      pendingOperationRef.current ||
      autoSyncSchedulerRef.current?.hasWork()
    ) {
      return;
    }
    const remote = cloudState.workbooks.find((item) => item.id === localWorkbookId);
    const remoteNotice = remote?.conflictNotice || null;
    const localNotice =
      asString(localConflictNoticeRef.current?.report?.workbookId) === localWorkbookId
        ? localConflictNoticeRef.current
        : null;
    const remoteReviewReady =
      remoteNotice?.resolutionAvailable === true &&
      !shouldRefreshWorkbookConflictReview(remoteNotice.report);
    const localReviewReady =
      localNotice?.resolutionAvailable === true &&
      !shouldRefreshWorkbookConflictReview(localNotice.report);
    if (!remote || remoteReviewReady || localReviewReady) return;
    const legacyNotice = remoteNotice || localNotice;
    if (
      legacyNotice?.resolutionAvailable === true &&
      asString(legacyNotice.sourceDevice) !== 'Mac'
    ) {
      return;
    }
    const syncState = readCloudWorkbookSyncState(resolvedSyncStorage, cloudUserId, localWorkbookId);
    // Only the adoption effect should fetch a decision completed elsewhere.
    if (
      !remoteNotice &&
      syncState.conflictNoticeId &&
      syncState.conflictRemoteRevision &&
      remote.revision > syncState.conflictRemoteRevision
    )
      return;
    if (cloudRevisionRegressed(remote, syncState)) {
      // A recreated/rolled-back record is not a legacy content conflict. Keep
      // the durable anchor latched until the user explicitly chooses a copy.
      return;
    }
    const reviewKey = `${cloudUserId}:${localWorkbookId}:${syncState.baseRevision || 'none'}:${remote.revision}:decision-policy-v2`;
    if (conflictReviewInFlightRef.current === reviewKey) return;
    conflictReviewInFlightRef.current = reviewKey;
    const localWorkbook = workbookRef.current;
    let active = true;
    void invoke('downloadWorkbook', { workbookId: localWorkbookId, expectedUserId: cloudUserId })
      .then(async (download) => {
        if (
          !active ||
          !(download && download.ok && download.workbook) ||
          workbookRef.current !== localWorkbook ||
          isQueuedDownload(download) ||
          asString(download.workbook.id) !== localWorkbookId
        ) {
          return;
        }
        const mergeBase = syncState.baseWorkbook || null;
        const merged = mergeWorkbookSnapshots({
          protectTransactions: true,
          base: mergeBase,
          local: localWorkbook,
          remote: download.workbook
        });
        if (merged.ok) {
          const result = await reconcileWorkbookBranches({
            userId: cloudUserId,
            workbookId: localWorkbookId,
            localWorkbook,
            syncState
          });
          if (result?.ok) await clearSharedConflictNotice(localWorkbookId, cloudUserId);
          return;
        }
        const review = describeWorkbookConflicts({
          base: mergeBase,
          local: localWorkbook,
          remote: download.workbook,
          conflicts: merged.conflicts,
          localLabel: 'This Mac',
          remoteLabel: 'iCloud copy'
        });
        await publishConflictReport({
          expectedUserId: cloudUserId,
          workbookId: localWorkbookId,
          baseRevision: syncState.baseRevision,
          remoteRevision: asRevision(asObject(download.metadata).revision) || remote.revision,
          sourceWorkbook: localWorkbook,
          baseWorkbook: mergeBase,
          review,
          force: true
        });
      })
      .finally(() => {
        if (conflictReviewInFlightRef.current === reviewKey) {
          conflictReviewInFlightRef.current = '';
        }
      });
    return () => {
      active = false;
    };
  }, [
    autoSyncEnabled,
    syncAnchorHydrated,
    autoSyncSchedulerRef,
    clearSharedConflictNotice,
    cloudState.status,
    cloudState.workbooks,
    cloudUserId,
    conflictedWorkbookIds,
    conflictReviewInFlightRef,
    invoke,
    localConflictNoticeRef,
    localWorkbookId,
    pendingOperationRef,
    publishConflictReport,
    reconcileWorkbookBranches,
    resolvedSyncStorage,
    workbookRef
  ]);

  useEffect(() => {
    if (
      !syncAnchorHydrated ||
      !autoSyncEnabled ||
      cloudState.status !== 'signed_in' ||
      !cloudUserId ||
      !localWorkbookId ||
      !conflictedWorkbookIds.has(localWorkbookId) ||
      pendingOperationRef.current ||
      autoSyncSchedulerRef.current?.hasWork()
    ) {
      return;
    }
    const remote = cloudState.workbooks.find((item) => item.id === localWorkbookId);
    const syncState = readCloudWorkbookSyncState(resolvedSyncStorage, cloudUserId, localWorkbookId);
    if (
      !remote ||
      cloudRevisionRegressed(remote, syncState) ||
      remote.conflictNotice ||
      !syncState.conflictNoticeId ||
      !syncState.conflictRemoteRevision ||
      remote.revision <= syncState.conflictRemoteRevision
    ) {
      return;
    }
    const adoptionKey = `${cloudUserId}:${localWorkbookId}:${remote.revision}`;
    if (resolvedConflictAdoptionRef.current === adoptionKey) return;
    resolvedConflictAdoptionRef.current = adoptionKey;
    const expectedWorkbook = workbookRef.current;
    let active = true;
    void invoke('downloadWorkbook', { workbookId: localWorkbookId, expectedUserId: cloudUserId })
      .then(async (download) => {
        const downloadState = stateFromResult(download);
        if (downloadState) applyRemoteState(downloadState);
        const revision = asRevision(asObject(download && download.metadata).revision);
        if (
          !active ||
          !(download && download.ok && download.workbook) ||
          workbookRef.current !== expectedWorkbook ||
          asString(download.workbook.id) !== localWorkbookId ||
          revision < remote.revision ||
          isQueuedDownload(download)
        ) {
          return;
        }
        // A different device may have resolved its review before it saw
        // an additional entry on this Mac. Never replace that entry silently.
        if (hasUnverifiedTransactionLoss(expectedWorkbook, download.workbook)) {
          const checked = mergeWorkbookSnapshots({
            base: expectedWorkbook,
            local: expectedWorkbook,
            remote: download.workbook,
            protectTransactions: true
          });
          if (!checked.ok) {
            await publishConflictReport({
              expectedUserId: cloudUserId,
              workbookId: localWorkbookId,
              baseRevision: syncState.baseRevision,
              remoteRevision: revision,
              sourceWorkbook: expectedWorkbook,
              baseWorkbook: expectedWorkbook,
              review: describeWorkbookConflicts({
                base: expectedWorkbook,
                local: expectedWorkbook,
                remote: download.workbook,
                conflicts: checked.conflicts,
                localLabel: 'This Mac',
                remoteLabel: 'iCloud copy'
              }),
              force: true
            });
            return;
          }
        }
        const persisted = await persistMergedWorkbook(
          expectedWorkbook,
          download.workbook,
          cloudUserId
        );
        if (!(persisted && persisted.ok)) return;
        writeCloudWorkbookSyncState(resolvedSyncStorage, cloudUserId, localWorkbookId, {
          revision,
          conflict: false,
          baseRevision: revision,
          baseWorkbook: persisted.workbook
        });
        if (typeof persistSyncState === 'function') {
          const durableResult = await persistSyncState(cloudUserId, localWorkbookId);
          if (!(durableResult && durableResult.ok)) return;
        }
        updateWorkbookConflict(localWorkbookId, false);
        conflictNoticePublicationRef.current = '';
        localConflictNoticeRef.current = null;
        setLocalConflictNotice(null);
        setUiState({
          pendingOperation: '',
          notice: 'The resolution from your other device was applied.',
          error: ''
        });
      })
      .finally(() => {
        if (resolvedConflictAdoptionRef.current === adoptionKey) {
          resolvedConflictAdoptionRef.current = '';
        }
      });
    return () => {
      active = false;
    };
  }, [
    applyRemoteState,
    autoSyncEnabled,
    syncAnchorHydrated,
    autoSyncSchedulerRef,
    cloudState.status,
    cloudState.workbooks,
    cloudUserId,
    conflictedWorkbookIds,
    conflictNoticePublicationRef,
    invoke,
    localConflictNoticeRef,
    localWorkbookId,
    pendingOperationRef,
    persistMergedWorkbook,
    persistSyncState,
    publishConflictReport,
    resolvedConflictAdoptionRef,
    resolvedSyncStorage,
    setLocalConflictNotice,
    setUiState,
    updateWorkbookConflict,
    workbookRef
  ]);
}
