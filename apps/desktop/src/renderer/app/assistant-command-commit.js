// Commits an Assistant candidate only after Cavalry's normal persistence boundary accepts it.
// Keeping this orchestration pure makes save failures and ordering independently testable.

import { recordTransactionDeletions, scheduleWorkbookSaveCommand } from '@cavalry/finance-core';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function asText(value) {
  return String(value == null ? '' : value).trim();
}

export async function commitAssistantCommandResultDurably({
  result,
  currentWorkbook,
  getCurrentWorkbook,
  saveWorkbook,
  now,
  applyCommandResult,
  isSaveEvent = () => false,
  updateCurrentWorkbook = () => {}
} = {}) {
  if (!(result && result.ok)) return result;
  if (typeof applyCommandResult !== 'function') {
    const error = new Error('The Assistant command commit adapter is unavailable.');
    error.code = 'assistant_commit_unavailable';
    throw error;
  }
  const workbookChanged = Boolean(result.workbook && result.workbook !== currentWorkbook);
  // Use the same save timestamp as manual commands before persistence sees the candidate.
  // The later screen update deliberately skips the already completed save effects.
  const candidate =
    workbookChanged &&
    currentWorkbook?.id === result.workbook.id &&
    Array.isArray(currentWorkbook?.transactions) &&
    Array.isArray(result.workbook.transactions)
      ? recordTransactionDeletions(
          result.workbook,
          currentWorkbook.transactions.map((row) => row.id)
        )
      : result.workbook;
  const nextWorkbook = workbookChanged
    ? scheduleWorkbookSaveCommand(candidate, { now }).workbook
    : candidate;
  let persistence = { status: 'not_required', durable: true };
  if (workbookChanged) {
    if (typeof saveWorkbook !== 'function') {
      const error = new Error('The workbook persistence adapter is unavailable.');
      error.code = 'assistant_persistence_unavailable';
      throw error;
    }
    let saved;
    try {
      saved = await saveWorkbook(nextWorkbook);
    } catch (cause) {
      const error = new Error(
        asText(cause?.message || cause) || 'The workbook could not be saved.'
      );
      error.code = 'assistant_persistence_failed';
      error.cause = cause;
      throw error;
    }
    if (!(saved && saved.ok)) {
      const error = new Error(asText(saved?.error) || 'The workbook change could not be saved.');
      error.code = 'assistant_persistence_failed';
      error.persistence = saved || { ok: false, error: error.message };
      throw error;
    }
    // A newer manual edit or another open workbook must never be replaced by
    // a deferred save. The scheduler can coalesce writes during an active save.
    if (
      getCurrentWorkbook &&
      (getCurrentWorkbook() !== currentWorkbook || (saved.cached && !saved.durable))
    ) {
      const error = new Error(
        'Could not verify this save. Check the current workbook before retrying.'
      );
      error.code = 'assistant_save_uncertain';
      throw error;
    }
    persistence = {
      status: saved.cached === true ? 'cached' : 'saved',
      savedAt: asText(saved.savedAt),
      ...(saved.fileSyncPending === true
        ? { storage: 'file_sync_pending' }
        : saved.fileUpdated === false
          ? { storage: 'local_recovery' }
          : {}),
      durable: true
    };
  }

  const committedResult = {
    ...result,
    ...(nextWorkbook ? { workbook: nextWorkbook } : {}),
    events: asArray(result.events).filter((event) => !isSaveEvent(event)),
    commitStatus: workbookChanged ? 'committed' : 'not_applicable',
    verificationStatus: 'verified',
    persistence
  };
  let applied;
  try {
    applied = await applyCommandResult(committedResult);
  } catch (cause) {
    if (workbookChanged) {
      // Persistence is already durable at this point. Keep subsequent Assistant reads aligned
      // with the file and report a committed-but-unverified outcome instead of claiming rollback.
      updateCurrentWorkbook(nextWorkbook);
      const detail = asText(cause?.message || cause);
      const error = new Error(
        `The workbook was saved, but Cavalry could not finish reconciling the updated view${
          detail ? `: ${detail}` : '.'
        }`
      );
      error.code = 'assistant_post_commit_reconciliation_failed';
      error.cause = cause;
      error.commitStatus = 'committed';
      error.verificationStatus = 'failed';
      error.persistence = persistence;
      throw error;
    }
    throw cause;
  }
  if (nextWorkbook) updateCurrentWorkbook(nextWorkbook);
  return {
    ...applied,
    commitStatus: committedResult.commitStatus,
    verificationStatus: committedResult.verificationStatus,
    persistence
  };
}
