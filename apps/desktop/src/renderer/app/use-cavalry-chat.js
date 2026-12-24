import { useCallback, useEffect, useState } from 'react';
import { introducesBrokenLinks } from '../features/assistant/cavalry-chat-dependencies.js';
import { csvStale } from '../features/assistant/cavalry-chat-csv.js';
import { chatRecoveryWorkbook, encodeChatChanges } from '../../shared/cavalry-chat-delta.js';
import {
  prepareChatDeletions,
  prepareChatEntries
} from '../features/assistant/cavalry-chat-entries.js';
import { listChatActions, prepareChatPlan } from '../features/assistant/cavalry-chat-plans.js';
import { readChatTool } from '../features/assistant/cavalry-chat-reads.js';

import { desktopContext, runDesktopAction } from '../features/assistant/cavalry-chat-desktop.js';
import {
  readChatNotes,
  changeChatNotes,
  notePostGuard
} from '../features/assistant/cavalry-chat-notes.js';

const revisions = new WeakMap();
const failure = (code, message) => ({ ok: false, error: { code, message } });
const stale = () =>
  failure('workbook_changed', 'Read get_workbook_context and check for changes before retrying.');
const uncertain = () =>
  failure(
    'save_uncertain',
    'Check the workbook and change history before retrying. The edit may have been saved.'
  );

function revisionOf(workbook) {
  if (!revisions.has(workbook)) revisions.set(workbook, crypto.randomUUID());
  return revisions.get(workbook);
}

function workbookDate(workbook, services) {
  if (!workbook.timezone) return services.today();
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: workbook.timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date(services.now()));
}

export async function runChatRequest(
  { id, name, args, revision, workbookId, requestId },
  { companion, workbookRef, services, commit, desktop }
) {
  const workbook = workbookRef.current;
  if (!workbook || workbook.id !== workbookId) return stale();
  const context = {
    today: workbookDate(workbook, services),
    services,
    confirmReview: companion?.confirmReview,
    revision: revisionOf(workbook),
    requestId,
    desktop,
    isCurrent: () => workbookRef.current === workbook
  };
  if (name === 'get_desktop_context') return desktopContext(desktop);
  if (name === 'read_notes') return readChatNotes(workbook, args);
  if (name === 'list_financial_actions') return listChatActions(workbook, args, context);
  if (
    ['get_workbook_context', 'find_transactions', 'analyze_spending', 'read_record_memo'].includes(
      name
    )
  ) {
    return readChatTool(workbook, name, args, context);
  }
  if (revision !== context.revision) return stale();
  if (name === 'desktop_action') return runDesktopAction(workbook, args, context);
  if (name === 'change_notes') return changeChatNotes(workbook, args, context);
  const draftCurrent = notePostGuard(
    workbook,
    name === 'apply_financial_actions' ? args.actions : null
  );
  let next, recovery, csvGuard;
  if (name === 'undo_change') {
    const undo = await companion.chat({
      action: 'undo',
      id,
      workbook: chatRecoveryWorkbook(workbook)
    });
    if (!undo.ok) return undo;
    // Preserve the current conversation even after a restart or a later Advisor reply.
    next = Object.hasOwn(workbook, 'advisorThreads')
      ? { ...undo.workbook, advisorThreads: workbook.advisorThreads }
      : undo.workbook;
    if (introducesBrokenLinks(workbook, next)) {
      return failure(
        'undo_conflict',
        'This change is now needed by other records. Undo the dependent edits first.'
      );
    }
    recovery = { receipt: { undone: undo.revisionIds } };
  } else {
    let staged;
    if (name === 'apply_financial_actions') staged = await prepareChatPlan(workbook, args, context);
    else if (name === 'delete_transactions') staged = prepareChatDeletions(workbook, args);
    else if (name === 'record_transactions' || name === 'update_transaction') {
      const batch =
        name === 'record_transactions'
          ? args
          : { entries: [{ ...args, operation: 'update_transaction' }] };
      staged = prepareChatEntries(workbook, batch, context);
    } else return failure('unknown_tool', 'Unsupported Cavalry tool.');
    if (!staged.ok) return staged;
    if (!staged.changes.length) return { ok: true, result: { ...staged.result, changed: false } };
    next = staged.workbook;
    csvGuard = staged.csvGuard;
    recovery = { receipt: staged.result, delta: encodeChatChanges(staged.changes) };
  }
  if (workbookRef.current !== workbook) return stale();
  if (csvGuard && !csvGuard.isCurrent()) return csvStale();
  const prepared = await companion.chat({ action: 'prepare', id, ...recovery });
  if (!prepared.ok) return prepared;
  if (!draftCurrent()) return failure('notes_changed', 'Read Notes again before posting.');
  if (workbookRef.current !== workbook) return stale();
  if (csvGuard && !csvGuard.begin()) return csvStale();
  try {
    const result = await commit(
      { ok: true, workbook: next, events: [] },
      { reason: 'chatgpt_changed' }
    );
    if (
      result?.commitStatus !== 'committed' ||
      result.verificationStatus !== 'verified' ||
      !result.persistence?.durable
    )
      return uncertain();
    const { storage } = result.persistence;
    return { ok: true, result: { changed: true, ...(storage ? { storage } : {}) } };
  } catch {
    return uncertain();
  } finally {
    csvGuard?.finish();
  }
}

const readLabels = {
  get_workbook_context: 'Accounts',
  get_desktop_context: 'Desktop settings',
  read_notes: 'Notes',
  read_record_memo: 'Record memo',
  analyze_spending: 'Financial report',
  find_transactions: 'Transactions',
  list_financial_actions: 'Planning options'
};

export function useCavalryChat({ companion, workbook, workbookRef, services, commit, desktop }) {
  const workbookId = workbook?.id || '';
  const [state, setState] = useState({});
  const updateConnection = useCallback(
    (result) => {
      setState((old) => ({
        workbookId,
        connected: result?.ok ? result.connected : old.workbookId === workbookId && old.connected,
        message: result?.ok
          ? ''
          : 'Could not verify the ChatGPT connection. Reopen Cavalry and retry.'
      }));
    },
    [workbookId]
  );

  useEffect(() => {
    if (!companion?.onChatRequest) return;
    return companion.onChatRequest(async (request) => {
      const response = await runChatRequest(request, {
        companion,
        workbookRef,
        services,
        desktop,
        commit
      }).catch(() =>
        failure(
          'request_failed',
          'Cavalry could not validate the request. Check the open workbook.'
        )
      );
      const read =
        response.ok && Object.hasOwn(readLabels, request.name)
          ? {
              code: request.id.slice(0, 8).toUpperCase(),
              at: services.now(),
              kind: readLabels[request.name]
            }
          : null;
      if (read) response.result.live_read = read;
      const accepted = await companion
        .chat({ action: 'respond', id: request.id, response })
        .catch(() => null);
      if (read && accepted?.ok) {
        setState((old) =>
          old.connected && old.workbookId === request.workbookId ? { ...old, lastRead: read } : old
        );
      }
    });
  }, [companion, workbookRef, services, commit, desktop]);
  useEffect(() => {
    if (!companion?.chat) return;
    let active = true;
    companion
      .chat({ action: 'bind', workbookId })
      .catch(() => null)
      .then((result) => {
        if (active) updateConnection(result);
      });
    return () => {
      active = false;
    };
  }, [companion, workbookId, updateConnection]);

  if (!companion?.chat || !workbookId) return null;
  const active = state.workbookId === workbookId;
  const connected = active && !!state.connected;
  return {
    name: workbook.name || 'this workbook',
    connected,
    busy: !active || !!state.busy,
    lastRead: connected ? state.lastRead : null,
    openChat: async () => {
      if (!connected) return;
      const response = await companion.chat({ action: 'open-chat', workbookId }).catch(() => null);
      setState((old) =>
        old.workbookId !== workbookId
          ? old
          : {
              ...old,
              message: response?.ok
                ? ''
                : 'Could not open ChatGPT. Open a local chat on this Mac and select @Cavalry.'
            }
      );
    },
    toggle: () => {
      setState((old) => ({ ...old, busy: true }));
      companion
        .chat({ action: 'bind', workbookId, enable: !connected })
        .catch(() => null)
        .then(updateConnection);
    },
    message: active ? state.message : ''
  };
}
