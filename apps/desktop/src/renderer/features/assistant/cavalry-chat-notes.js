// Notes is a device-local draft. Only post_note enters the workbook's transaction
// journal. Draft changes store their own recovery point in the same atomic write.
import { submitNotesBatchCommand } from '../notes/notes-controller.js';
import { parseNotesText, resolveNotesEntry } from '../notes/notes-parser.js';
import {
  withNotesBatchDuplicateReview,
  withNotesDuplicateReview
} from '../notes/notes-duplicate-review.js';
import {
  NOTES_BEFORE_CHANGE,
  NOTES_DRAFT_CHANGED,
  draftKey,
  noteTransactionId,
  prepareNotesDraftEntries,
  readNotesDraft,
  reconcileNotesDraft
} from '../notes/notes-draft-storage.js';
import { fail, invalid, rejected } from './cavalry-chat-plan-support.js';
import { chatLabel } from './cavalry-chat-reads.js';

const stale = () => fail('notes_changed', 'Read Notes again before changing this draft.');
const unavailable = () =>
  fail(
    'notes_unavailable',
    'Could not verify Notes storage. Check Notes in Cavalry before retrying.'
  );
const busy = () =>
  fail('notes_busy', 'Finish editing or reviewing in Notes before changing the draft.');
const maxText = 32000;
const keysOnly = (obj, keys) =>
  obj &&
  typeof obj === 'object' &&
  !Array.isArray(obj) &&
  Object.keys(obj).every((key) => keys.includes(key));
const editable = [
  'amount',
  'date',
  'currency',
  'fxRateToBase',
  'description',
  'categoryId',
  'primaryAccountId',
  'secondaryAccountId',
  'template',
  'transactionNote'
];

async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const buffer = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function revision(workbook, draft) {
  const { text, reviewedText, entries, editingEntry } = draft;
  // A ledger post changes the visible row but not its source. This lets
  // consecutive post_note actions use a single draft revision.
  return digest([
    workbook.id,
    text,
    reviewedText,
    entries.map((entry) => entry.chatPendingEntry || entry),
    editingEntry
  ]);
}

async function snapshot(workbook) {
  if (!workbook?.id) return unavailable();
  const key = draftKey(workbook.id);
  const raw = window.localStorage.getItem(key);
  const stored = raw ? JSON.parse(raw) : null;
  if (
    raw !== null &&
    (!stored ||
      typeof stored.text !== 'string' ||
      !Array.isArray(stored.entries) ||
      (stored.chatRecovery && !Array.isArray(stored.chatRecovery)))
  )
    return unavailable();
  const draft = readNotesDraft(workbook);
  if (draft.loadFailed) return unavailable();
  const notesRevision = await revision(workbook, stored || draft);
  const isFresh = () => window.localStorage.getItem(key) === raw;
  if (!isFresh()) return stale();
  return { ok: true, key, draft, notesRevision, isFresh, history: stored?.chatRecovery || [] };
}

function counts(draft) {
  const pending = draft.entries.filter((entry) => !entry.transactionId);
  const reviewed = draft.text === draft.reviewedText;
  return {
    length: draft.text.length,
    reviewed,
    pending: pending.length,
    ready: reviewed ? pending.filter((entry) => entry.issues.length === 0).length : 0,
    posted: draft.entries.length - pending.length
  };
}

function details(entry, includeText) {
  const result = {
    entryId: entry.id,
    line: entry.lineNumber,
    ...(entry.transactionId ? { transactionId: entry.transactionId } : {}),
    issues: entry.issues.map(({ code, field }) => ({ code, field }))
  };
  if (includeText) {
    for (const field of editable) {
      if (field === 'transactionNote') continue;
      result[field] = field === 'description' ? chatLabel(entry.description) : entry[field];
    }
  }
  return result;
}

export async function readChatNotes(workbook, args = {}) {
  const { offset = 0, textOffset = 0, includeText = false } = args;
  if (
    !keysOnly(args, ['offset', 'textOffset', 'includeText']) ||
    typeof includeText !== 'boolean' ||
    ![offset, textOffset].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return invalid('Check the Notes read options.');
  try {
    const state = await snapshot(workbook);
    if (!state.ok) return state;
    const { draft, notesRevision, history } = state;
    const entries = draft.entries
      .slice(offset, offset + 50)
      .map((entry) => details(entry, includeText));
    const result = {
      notesRevision,
      ...counts(draft),
      entries,
      nextOffset: offset + entries.length < draft.entries.length ? offset + entries.length : null,
      latestRecoveryId:
        history.findLast((item) => item.afterRevision === notesRevision)?.recoveryId || null
    };
    if (includeText) {
      const safe = draft.text
        .replace(/\d(?:[ -]?\d){11,}/g, '••••')
        .replace(/(?:Bearer\s+|sk-)[\w.-]{10,}/gi, '••••');
      result.text = safe.slice(textOffset, textOffset + 4000);
      result.nextTextOffset = textOffset + 4000 < safe.length ? textOffset + 4000 : null;
    }
    return { ok: true, result };
  } catch {
    return unavailable();
  }
}

function validFields(fields) {
  return (
    keysOnly(fields, editable) &&
    Object.entries(fields).every(([key, value]) => {
      if (key === 'amount' || key === 'fxRateToBase') {
        const scale = key === 'amount' ? 100 : 100000000;
        const units = Math.round(value * scale);
        return (
          Number.isFinite(value) &&
          value > 0 &&
          Number.isSafeInteger(units) &&
          units / scale === value
        );
      }
      if (
        typeof value !== 'string' ||
        value.includes('\0') ||
        value.length > (key === 'transactionNote' ? 2000 : 240)
      )
        return false;
      return (
        key !== 'template' ||
        ['expense_paid', 'expense_charged', 'income_received', 'transfer'].includes(value)
      );
    })
  );
}

function editRow(workbook, draft, entry, { fields = {}, confirmDuplicate = false }) {
  if (
    !validFields(fields) ||
    typeof confirmDuplicate !== 'boolean' ||
    (!Object.keys(fields).length && !confirmDuplicate)
  )
    return invalid('Supply the exact fields to correct.');
  if (draft.text !== draft.reviewedText)
    return fail('review_required', 'Review the updated text before editing a row.');
  const candidate = { ...entry, ...fields, manuallyReviewed: false };
  if (Object.hasOwn(fields, 'description')) candidate.autoTransferDescription = false;
  const resolved = resolveNotesEntry(workbook, candidate);
  if (fields.template && resolved.template !== fields.template)
    return invalid('The requested template conflicts with the category or account.');
  if (resolved.issues.length) return invalid(resolved.issues[0].message);
  // Resolving a category must not also confirm an ambiguous amount or date.
  if (
    entry.issues.some(
      (issue) =>
        issue.field !== 'review' &&
        !Object.hasOwn(fields, issue.field) &&
        !(resolved.template === 'transfer' && issue.field === 'categoryId')
    )
  )
    return fail(
      'review_required',
      'Supply every flagged field from read_notes to confirm this row.'
    );
  const edited = withNotesDuplicateReview(workbook, resolved);
  const entries = withNotesBatchDuplicateReview(
    draft.entries.map((item) => (item === entry ? edited : item))
  );
  const row = entries.find((item) => item.id === entry.id);
  if (row.issues.length && !confirmDuplicate)
    return fail(
      'duplicate_review',
      'Confirm that this is a separate transaction before accepting a duplicate.'
    );
  if (confirmDuplicate && !row.issues.length) return invalid('Only confirm a matching duplicate.');
  return {
    ...draft,
    entries: entries.map((item) =>
      item === row ? { ...row, manuallyReviewed: confirmDuplicate, issues: [] } : item
    )
  };
}

function propose(workbook, state, args, context) {
  const { draft, history, notesRevision } = state;
  const { operation, text, entryId } = args;
  const options = {
    append: ['text'],
    replace: ['text'],
    clear: [],
    review: [],
    edit: ['entryId', 'fields', 'confirmDuplicate'],
    remove: ['entryId'],
    undo: ['recoveryId']
  };
  if (
    !Object.hasOwn(options, operation) ||
    !keysOnly(args, ['operation', 'notesRevision', ...options[operation]])
  )
    return invalid('Use only the fields for the chosen Notes operation.');
  if (operation === 'undo') {
    const record = history.find((item) => item.recoveryId === args.recoveryId);
    if (!record || !args.recoveryId || record.afterRevision !== notesRevision)
      return fail(
        'undo_conflict',
        'Undo later Notes changes first. Do not overwrite a newer draft.'
      );
    return record.before;
  }
  if (operation === 'clear') return { text: '', entries: [], reviewedText: '', editingEntry: null };
  if (operation === 'append' || operation === 'replace') {
    if (typeof text !== 'string' || !text.trim() || text.includes('\0'))
      return invalid('Supply note text or use clear.');
    const next =
      operation === 'append' && draft.text
        ? draft.text + (draft.text.endsWith('\n') ? '' : '\n') + text
        : text;
    if (next.length > maxText) return invalid('Use a draft of 32,000 characters or fewer.');
    return { ...draft, text: next };
  }
  if (operation === 'review') {
    if (!draft.text.trim() || draft.text.length > maxText)
      return invalid('Review a nonempty draft of up to 32,000 characters.');
    if (draft.text === draft.reviewedText && draft.entries.some((entry) => !entry.transactionId))
      return draft;
    const parsed = parseNotesText(draft.text, workbook, { today: () => context.today });
    if (parsed.length > 100) return invalid('Review at most 100 entries at a time.');
    const { added, prepared } = prepareNotesDraftEntries(
      workbook,
      draft.entries,
      parsed,
      'notes_batch_' + crypto.randomUUID()
    );
    return { ...draft, entries: [...added, ...prepared], reviewedText: draft.text };
  }
  const matches = draft.entries.filter((item) => item.id === entryId);
  if (matches.length !== 1 || matches[0].transactionId)
    return invalid('Choose one pending row. For posted entries use the transaction tools.');
  if (operation === 'remove')
    return { ...draft, entries: draft.entries.filter((entry) => entry.id !== entryId) };
  return editRow(workbook, draft, matches[0], args);
}

function available(workbook) {
  return window.dispatchEvent(
    new CustomEvent(NOTES_BEFORE_CHANGE, { cancelable: true, detail: { workbookId: workbook.id } })
  );
}

// Draft-only typing doesn't change workbook identity. Recheck after the host
// has prepared the workbook recovery point and before committing a note post.
export function notePostGuard(workbook, actions) {
  if (!Array.isArray(actions) || !actions.some((action) => action?.name === 'post_note'))
    return () => true;
  try {
    const key = draftKey(workbook.id);
    const original = window.localStorage.getItem(key);
    return () => {
      try {
        return window.localStorage.getItem(key) === original && available(workbook);
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export async function changeChatNotes(workbook, args, context = {}) {
  try {
    const state = await snapshot(workbook);
    if (!state.ok) return state;
    const { requestId, isCurrent } = context;
    if (!requestId) return invalid('Supply a request ID for this Notes change.');
    const fingerprint = await digest(args);
    const prior = state.history.find((item) => item.requestId === requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        return fail('request_conflict', 'Use a new request ID for a different change.');
      if (
        prior.afterRevision !== state.notesRevision ||
        !state.isFresh() ||
        (isCurrent && !isCurrent())
      )
        return stale();
      return { ok: true, result: { ...prior.receipt, replayed: true } };
    }
    if (args.notesRevision !== state.notesRevision) return stale();
    if (state.draft.editingEntry) return busy();
    const proposal = propose(workbook, state, args, context);
    if (proposal.ok === false) return proposal;
    const next = reconcileNotesDraft(workbook, proposal);
    const afterRevision = await revision(workbook, next);
    if (!available(workbook)) return busy();
    if ((isCurrent && !isCurrent()) || !state.isFresh()) return stale();
    if (afterRevision === state.notesRevision)
      return {
        ok: true,
        result: { notesRevision: afterRevision, changed: false, ...counts(next) }
      };
    const recoveryId = crypto.randomUUID();
    const receipt = {
      changed: true,
      status: 'saved',
      notesRevision: afterRevision,
      recoveryId,
      ...counts(next)
    };
    const record = {
      requestId,
      fingerprint,
      before: state.draft,
      afterRevision,
      recoveryId,
      receipt
    };
    // Keep bounded history, never discard the backup for the current change.
    const chatRecovery = [...state.history.slice(-19), record];
    while (chatRecovery.length > 1 && JSON.stringify(chatRecovery).length > 1000000)
      chatRecovery.shift();
    if (JSON.stringify(record).length > 1000000)
      return fail(
        'notes_too_large',
        'There is not enough space for a recovery point. Reduce the draft in Notes.'
      );
    const encoded = JSON.stringify({ ...next, chatRecovery });
    window.localStorage.setItem(state.key, encoded);
    if (window.localStorage.getItem(state.key) !== encoded) return unavailable();
    window.dispatchEvent(
      new CustomEvent(NOTES_DRAFT_CHANGED, { detail: { workbookId: workbook.id } })
    );
    return { ok: true, result: receipt };
  } catch {
    return unavailable();
  }
}

export async function postChatNote(workbook, { entryId, notesRevision }, context) {
  let state;
  try {
    state = await snapshot(workbook);
    if (!state.ok) return state;
    if (state.notesRevision !== notesRevision || !state.isFresh()) return stale();
    if (state.draft.editingEntry || !available(workbook)) return busy();
  } catch {
    return unavailable();
  }
  const { draft } = state;
  const matches = draft.entries.filter((entry) => entry.id === entryId);
  if (matches.length !== 1 || matches[0].transactionId)
    return invalid('Select one unposted Notes entry.');
  const [entry] = matches;
  if (draft.text !== draft.reviewedText || entry.issues.length)
    return fail('review_required', 'Review the draft and resolve all flagged fields first.');
  const transactionId = noteTransactionId(entry);
  if (!transactionId || workbook.transactions.some((item) => item.id === transactionId))
    return invalid('Check the existing transaction before retrying.');
  const createId = (prefix) =>
    prefix.startsWith('txn_')
      ? transactionId
      : context.services.createId?.(prefix) || prefix + '_' + crypto.randomUUID();
  const result = submitNotesBatchCommand(workbook, [entry], {
    ...context.services,
    transactionBuilderServices: { createId }
  });
  if (!result.ok) return rejected(result);
  if (result.transactions.length !== 1 || result.transactions[0].id !== transactionId)
    return fail('notes_post_failed', 'Could not verify the resulting transaction.');
  return {
    ok: true,
    workbook: result.workbook,
    transactionId,
    summary: { id: transactionId, entry_id: entryId }
  };
}
