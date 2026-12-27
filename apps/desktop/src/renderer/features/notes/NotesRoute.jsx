import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { submitNotesBatchCommand } from './notes-controller.js';
import { parseNotesWithAi } from './notes-ai-parser.js';
import { notesBalanceAccounts, parseNotesText, resolveNotesEntry } from './notes-parser.js';
import {
  withNotesBatchDuplicateReview,
  withNotesDuplicateReview
} from './notes-duplicate-review.js';
import { useAmountVisibility } from '../../app/AmountVisibilityProvider.jsx';
import { NotesWorkspace } from './NotesWorkspace.jsx';
import { NotesDialog } from './NotesDialog.jsx';
import { accountForReview, applyAccountChoice, editNotesField } from './notes-review.js';
import {
  NOTES_BEFORE_CHANGE,
  NOTES_DRAFT_CHANGED,
  readNotesDraft,
  writeNotesDraft,
  reconcileNotesDraft,
  prepareNotesDraftEntries,
  transactionFingerprint
} from './notes-draft-storage.js';

export function NotesRoute({ advisor, workbook = {}, services = {}, onAction, onCommandResult }) {
  const workbookId = String(workbook.id || 'workbook');
  const [draft, setDraft] = useState(() => readNotesDraft(workbook));
  const { text, entries, editingEntry, reviewedText } = draft;
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [processing, setProcessing] = useState(false);
  const [storageFailed, setStorageFailed] = useState(false);
  const [canConfigureAi, setCanConfigureAi] = useState(false);
  const [undoDraft, setUndoDraft] = useState(null);
  const { amountsHidden } = useAmountVisibility();
  const [quick, setQuick] = useState(null);
  const quickEntry = quick && entries.find((item) => item.id === quick.id && !item.transactionId);
  const selected = editingEntry || quickEntry;
  const processRequest = useRef(0);
  const entriesWorkbookId = useRef(workbookId);
  const latestWorkbook = useRef(workbook);
  const mounted = useRef(true);
  const commitLock = useRef(false);
  const latestTransactions = useRef(workbook.transactions);
  const transactionsHeadingRef = useRef(null);
  const pending = entries.filter((entry) => !entry.transactionId);
  const ready = pending.filter((entry) => !entry.issues.length);
  const changedSinceReview = entries.length > 0 && text !== reviewedText;

  useEffect(() => {
    if (!notice || canConfigureAi || /added\.|updated\./i.test(notice)) return;
    const timer = setTimeout(
      () => {
        setNotice('');
        if (undoDraft && !undoDraft.clear) setUndoDraft(null);
      },
      undoDraft && !undoDraft.clear ? 8000 : 4000
    );
    return () => clearTimeout(timer);
  }, [notice, canConfigureAi, undoDraft]);
  useLayoutEffect(() => {
    latestWorkbook.current = workbook;
  }, [workbook]);
  useLayoutEffect(() => {
    if (entriesWorkbookId.current !== workbookId) {
      processRequest.current += 1;
      entriesWorkbookId.current = workbookId;
      latestTransactions.current = workbook.transactions;
      setQuick(null);
      setDraft(readNotesDraft(workbook));
      setNotice('');
      setError('');
      setUndoDraft(null);
      setCanConfigureAi(false);
      setProcessing(false);
      return;
    }
    setStorageFailed(draft.loadFailed || !writeNotesDraft(workbookId, draft));
  }, [draft, workbook, workbookId]);
  useLayoutEffect(() => {
    const beforeChange = (event) => {
      if (event.detail?.workbookId !== workbookId) return;
      if (processing || storageFailed || selected || commitLock.current) event.preventDefault();
    };
    const changed = (event) => {
      if (event.detail?.workbookId !== workbookId) return;
      setQuick(null);
      setDraft(readNotesDraft(latestWorkbook.current));
      setNotice('Notes updated by ChatGPT.');
      setError('');
      setCanConfigureAi(false);
      setUndoDraft(null);
    };
    window.addEventListener(NOTES_BEFORE_CHANGE, beforeChange);
    window.addEventListener(NOTES_DRAFT_CHANGED, changed);
    return () => {
      window.removeEventListener(NOTES_BEFORE_CHANGE, beforeChange);
      window.removeEventListener(NOTES_DRAFT_CHANGED, changed);
    };
  }, [processing, storageFailed, selected, workbookId]);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      processRequest.current += 1;
    };
  }, []);
  useEffect(() => {
    if (latestTransactions.current === workbook.transactions) return;
    latestTransactions.current = workbook.transactions;
    setDraft((current) => reconcileNotesDraft(workbook, current));
  }, [workbook, workbook.transactions]);

  const focusEditButton = (entryId) => {
    window.requestAnimationFrame(() => {
      if (mounted.current && !document.querySelector('[data-react-modal]'))
        document.getElementById(`notes-edit-${entryId}`)?.focus();
    });
  };
  const updateText = (value) => {
    processRequest.current += 1;
    setDraft((current) => ({ ...current, text: value, loadFailed: false }));
    setNotice('');
    setError('');
    setUndoDraft(null);
    setCanConfigureAi(false);
  };
  const reviewNotes = async (useAi = false) => {
    if (!text.trim() || processing || selected || amountsHidden) return;
    if (
      text === reviewedText &&
      pending.length &&
      (!useAi || pending.some((entry) => entry.manuallyReviewed || entry.accountReviewed))
    ) {
      setNotice('Add or remove the current drafts before preparing them again.');
      return;
    }
    setUndoDraft(null);
    const workbookAtStart = workbook;
    const request = ++processRequest.current;
    setProcessing(true);
    setNotice('');
    setError('');
    setCanConfigureAi(false);
    try {
      const options = {
        advisor,
        createId: services.createId,
        today: services.today || services.defaultDate
      };
      const result = useAi
        ? await parseNotesWithAi(text, workbook, options)
        : { entries: parseNotesText(text, workbook, options), mode: 'local' };
      if (!mounted.current || processRequest.current !== request) return;
      if (latestWorkbook.current !== workbookAtStart) {
        setError('Your workbook changed while reviewing. Review the note again.');
        return;
      }
      const batchId =
        typeof services.createId === 'function'
          ? services.createId('notes_batch')
          : `notes-batch-${Date.now()}-${request}`;
      const { added, savedSources, prepared } = prepareNotesDraftEntries(
        workbook,
        entries,
        result.entries,
        batchId
      );
      setDraft((current) => ({
        ...current,
        entries: [...added, ...prepared],
        editingEntry: null,
        reviewedText: text
      }));
      setNotice(
        !prepared.length && savedSources.size && result.entries.length
          ? 'These transactions are already added.'
          : result.notice || ''
      );
      setCanConfigureAi(result.canConfigure === true);
    } catch {
      if (mounted.current && processRequest.current === request)
        setError('Could not review this note. Your writing is still here.');
    } finally {
      if (mounted.current && processRequest.current === request) setProcessing(false);
    }
  };
  const commitEntries = (batch) => {
    if (commitLock.current || !batch.length) return false;
    if (typeof onCommandResult !== 'function') {
      setError('The transaction connection is unavailable. Your draft is still here.');
      return false;
    }
    setUndoDraft(null);
    commitLock.current = true;
    try {
      const result = submitNotesBatchCommand(workbook, batch, services);
      if (!result.ok) {
        setError(result.errors?.[0]?.message || 'Could not add these transactions.');
        return false;
      }
      const committed = onCommandResult?.(result);
      if (committed?.ok === false) {
        setError(committed.errors?.[0]?.message || 'Could not save these transactions.');
        return false;
      }
      const saved = new Map(
        batch.map((entry, index) => {
          const transaction = result.transactions[index];
          return [
            entry.id,
            {
              ...entry,
              transactionId: transaction.id,
              transactionFingerprint: transactionFingerprint(transaction),
              issues: []
            }
          ];
        })
      );
      setDraft((current) => ({
        ...current,
        entries: current.entries.map((entry) => saved.get(entry.id) || entry),
        editingEntry: null
      }));
      setError('');
      setCanConfigureAi(false);
      setNotice(
        batch[0].transactionId
          ? 'Transaction updated.'
          : `${batch.length} transaction${batch.length === 1 ? '' : 's'} added.`
      );
      return true;
    } catch {
      setError('Could not save these transactions. Your draft is still here.');
      return false;
    } finally {
      commitLock.current = false;
    }
  };
  const addReady = () => {
    if (changedSinceReview || selected || processing || amountsHidden) return;
    const checked = ready.map((entry) =>
      withNotesDuplicateReview(
        workbook,
        resolveNotesEntry(workbook, entry, { keepInferenceIssues: true })
      )
    );
    if (checked.some((entry) => entry.issues.length)) {
      setDraft((current) => reconcileNotesDraft(workbook, current));
      setError('Some details changed. Check the highlighted rows.');
      return;
    }
    commitEntries(checked);
  };
  const saveEdit = () => {
    if (!editingEntry || changedSinceReview) return;
    const existing = (workbook.transactions || []).find(
      (transaction) => transaction.id === editingEntry.transactionId
    );
    if (editingEntry.transactionId && !existing) {
      setError('This transaction no longer exists.');
      setDraft((current) => ({
        ...current,
        entries: current.entries.filter((entry) => entry.id !== editingEntry.id),
        editingEntry: null
      }));
      return;
    }
    if (
      existing &&
      editingEntry.transactionFingerprint &&
      transactionFingerprint(existing) !== editingEntry.transactionFingerprint
    ) {
      setError(
        'This transaction changed elsewhere. Cancel and reopen Edit to use its latest details.'
      );
      return;
    }
    const resolved = resolveNotesEntry(
      workbook,
      {
        ...editingEntry,
        primaryAccountId: accountForReview(editingEntry, 'primaryAccountId'),
        secondaryAccountId: accountForReview(editingEntry, 'secondaryAccountId')
      },
      { manuallyReviewed: true }
    );
    if (resolved.issues.length) {
      setDraft((current) => ({ ...current, editingEntry: resolved }));
      setError('Fix the highlighted details before continuing.');
      return;
    }
    if (resolved.transactionId) {
      if (commitEntries([resolved])) focusEditButton(resolved.id);
      return;
    }
    setDraft((current) => ({
      ...current,
      entries: withNotesBatchDuplicateReview(
        current.entries.map((entry) => (entry.id === resolved.id ? resolved : entry))
      ),
      editingEntry: null
    }));
    setNotice('Details confirmed. Ready to add.');
    setCanConfigureAi(false);
    setError('');
    focusEditButton(resolved.id);
  };
  const clearNotes = () => {
    setUndoDraft({ draft, clear: true });
    setDraft({ text: '', entries: [], editingEntry: null, reviewedText: '' });
    setNotice('Note cleared. Saved transactions stay in the ledger.');
    setCanConfigureAi(false);
    setError('');
  };
  const removeDraft = (entry, index) => {
    setUndoDraft({ draft: { ...draft, editingEntry: null }, removed: true });
    const neighbor = entries[index + 1] || entries[index - 1];
    setDraft((current) => ({
      ...current,
      entries: withNotesBatchDuplicateReview(
        current.entries.filter((candidate) => candidate.id !== entry.id)
      ),
      editingEntry: current.editingEntry?.id === entry.id ? null : current.editingEntry
    }));
    setNotice('Draft removed. Your note is unchanged.');
    setCanConfigureAi(false);
    setError('');
    if (neighbor) focusEditButton(neighbor.id);
    else transactionsHeadingRef.current?.focus();
  };

  const undo = () => {
    setDraft(reconcileNotesDraft(workbook, undoDraft.draft));
    setUndoDraft(null);
    setError('');
    setNotice('');
  };
  const openEntry = (entry, field) => {
    setNotice('');
    setUndoDraft(null);
    setCanConfigureAi(false);
    setError('');
    if (field) setQuick({ id: entry.id, field });
    else setDraft((current) => ({ ...current, editingEntry: { ...entry } }));
  };
  const cancel = () => {
    setError('');
    setQuick(null);
    if (editingEntry) {
      setDraft((current) => ({ ...current, editingEntry: null }));
    }
  };
  const pickAccount = (field, id) => {
    if (!quickEntry || field !== quick.field || changedSinceReview || amountsHidden) return;
    if (
      !notesBalanceAccounts(workbook).some(
        (account) => account.group.toLowerCase() === 'asset' && String(account.id) === id
      )
    ) {
      setError('Choose an active asset account.');
      return;
    }
    setUndoDraft({ draft });
    setDraft((current) => ({
      ...current,
      entries: applyAccountChoice(workbook, current.entries, quickEntry, field, id)
    }));
    setQuick(null);
    setError('');
    setNotice('Account updated for this draft.');
  };
  const index = selected ? entries.findIndex((entry) => entry.id === selected.id) : -1;
  const showDialog = selected && !amountsHidden;
  return (
    <section className="notes-route" data-react-route="notes">
      <header className="notes-title">
        <h1>
          <svg
            aria-hidden="true"
            width="22"
            height="22"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinejoin="round"
            strokeLinecap="round"
          >
            <path d="M5 3h14a2 2 0 0 1 2 2v10l-6 6H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM15 21v-6h6M8 8h8M8 12h5" />
          </svg>
          Notes
        </h1>
        <div>
          {undoDraft?.clear && (
            <button type="button" className="notes-button" onClick={undo}>
              Undo clear
            </button>
          )}
          <button
            type="button"
            className="notes-button notes-clear-button"
            aria-label="Clear the Notes draft and list; saved transactions stay in the ledger"
            disabled={
              processing || amountsHidden || Boolean(selected) || (!text && !entries.length)
            }
            onClick={clearNotes}
          >
            <CavalryIcon name="delete" />
            Clear note
          </button>
        </div>
      </header>
      {storageFailed && (
        <div className="notes-storage-warning" role="alert">
          This note could not be saved. Keep this page open and copy your writing somewhere safe.
        </div>
      )}
      <NotesWorkspace
        key={workbookId}
        workbook={workbook}
        draft={draft}
        processing={processing}
        amountsHidden={amountsHidden}
        ready={ready}
        pending={pending}
        headingRef={transactionsHeadingRef}
        stale={changedSinceReview}
        removed={undoDraft?.removed}
        onReview={reviewNotes}
        onChange={updateText}
        onEdit={openEntry}
        onAdd={addReady}
        onAccount={openEntry}
      />
      {showDialog && (
        <NotesDialog
          key={selected.id}
          workbook={workbook}
          position={index + 1}
          entry={selected}
          quickField={quick?.field}
          onPick={pickAccount}
          onCancel={cancel}
          onChange={(field, value) => {
            setError('');
            setDraft((current) => ({
              ...current,
              editingEntry: editNotesField(current.editingEntry, field, value)
            }));
          }}
          onRemove={() => removeDraft(selected, index)}
          onSave={saveEdit}
          disabled={processing || changedSinceReview}
          error={
            changedSinceReview
              ? 'Your note changed. Cancel this edit and review the new text.'
              : error
          }
        />
      )}
      {!showDialog && (notice || error) && (
        <div className="notes-feedback" role={error ? 'alert' : 'status'}>
          <PrivateValue>{error || notice}</PrivateValue>
          {!error && undoDraft && !undoDraft.clear && (
            <button type="button" onClick={undo}>
              Undo
            </button>
          )}
          {!error && canConfigureAi && (
            <button
              type="button"
              onClick={() =>
                onAction?.({
                  type: 'route/navigate',
                  payload: { routeId: 'settings', sectionId: 'settings-advisor' }
                })
              }
            >
              AI settings
            </button>
          )}
          {!error && !canConfigureAi && /\b(?:added|updated)\./i.test(notice) && (
            <button
              type="button"
              onClick={() => onAction?.({ type: 'route/navigate', payload: { routeId: 'ledger' } })}
            >
              View transactions
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss notice"
            onClick={() => {
              setNotice('');
              setError('');
              if (!undoDraft?.clear) setUndoDraft(null);
            }}
          >
            <CavalryIcon name="close" />
          </button>
        </div>
      )}
    </section>
  );
}
