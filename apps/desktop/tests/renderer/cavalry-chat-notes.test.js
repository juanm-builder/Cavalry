import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { serializeWorkbookForSave, deserializeWorkbookFromFile } from '@cavalry/finance-core';
import {
  readChatNotes,
  changeChatNotes,
  notePostGuard
} from '../../src/renderer/features/assistant/cavalry-chat-notes.js';
import { prepareChatPlan } from '../../src/renderer/features/assistant/cavalry-chat-plans.js';
import {
  draftKey,
  readNotesDraft,
  writeNotesDraft,
  NOTES_BEFORE_CHANGE,
  NOTES_DRAFT_CHANGED
} from '../../src/renderer/features/notes/notes-draft-storage.js';
import { encodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';

const today = '2026-09-10';
const context = {
  today,
  services: {
    today: () => today,
    now: () => today + 'T04:05:06Z',
    createId: (prefix) => prefix + '_' + crypto.randomUUID()
  }
};
const source = today + '\n₱180 food cash';
let w;
beforeEach(() => {
  w = { ...makeBasicSpendingWorkbook(), transactions: [] };
  const storage = new Map();
  const localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
  };
  vi.stubGlobal('window', Object.assign(new EventTarget(), { localStorage }));
});
afterEach(() => vi.unstubAllGlobals());
const read = async (workbook = w, args = {}) => {
  const result = await readChatNotes(workbook, args);
  expect(result.error).toBeUndefined();
  return result.result;
};
const apply = async (operation, args = {}, workbook = w) => {
  const { notesRevision } = await read(workbook);
  const reply = await changeChatNotes(
    workbook,
    { operation, notesRevision, ...args },
    { ...context, requestId: crypto.randomUUID() }
  );
  expect(reply.error).toBeUndefined();
  const saved = await read(workbook);
  expect(saved.notesRevision).toBe(reply.result.notesRevision);
  return reply.result;
};
const post = (workbook, ...actions) => prepareChatPlan(workbook, { actions }, context);
const rows = ({ notesRevision, entries }) =>
  entries.map(({ entryId }) => ({ name: 'post_note', arguments: { entryId, notesRevision } }));
const review = async (text = source) => {
  await apply('replace', { text });
  await apply('review');
  return read();
};

describe('Cavalry Chat local Notes', () => {
  it('detects local draft edits while a posting recovery point is being prepared', async () => {
    const data = await review();
    const current = notePostGuard(w, rows(data));
    const unrelated = notePostGuard(w, [{ name: 'create_bill' }]);
    expect(current()).toBe(true);
    writeNotesDraft(w.id, { ...readNotesDraft(w), text: 'The amount has changed' });
    expect(current()).toBe(false);
    expect(unrelated()).toBe(true);
  });

  it('redacts by default, permits explicit paged reads and supports append, replace, clear and undo', async () => {
    const notices = [];
    window.addEventListener(NOTES_DRAFT_CHANGED, (e) => notices.push(e.detail));
    await apply('append', { text: 'Private note 1234 5678 9876 5432\n' + 'x'.repeat(4000) });
    expect(JSON.stringify(await read())).not.toContain('Private');
    const explicit = await read(w, { includeText: true });
    expect(explicit.text).toContain('Private note ••••');
    expect(explicit.nextTextOffset).toBe(4000);
    expect((await read(w, { includeText: true, textOffset: 4000 })).nextTextOffset).toBeNull();
    await apply('replace', { text: source });
    await apply('append', { text: '₱230 food cash' });
    const saved = readNotesDraft(w);
    const { recoveryId } = await apply('clear');
    expect(readNotesDraft(w).text).toBe('');
    expect(writeNotesDraft(w.id, readNotesDraft(w))).toBe(true);
    await apply('undo', { recoveryId });
    expect(readNotesDraft(w)).toEqual(saved);
    expect(notices).toEqual(Array(5).fill({ workbookId: w.id }));
  });

  it('reviews, edits and removes pending rows without leaking raw fields or touching the ledger', async () => {
    const data = await review(source + '\n₱230 food cash');
    expect(data.ready).toBe(2);
    const [first, second] = data.entries;
    expect(first).not.toHaveProperty('amount');
    expect(first).not.toHaveProperty('sourceText');
    await apply('edit', {
      entryId: first.entryId,
      fields: { amount: 222.16, description: 'Private meal', transactionNote: 'secret' }
    });
    const explicit = await read(w, { includeText: true });
    expect(explicit.entries[0]).toMatchObject({
      amount: 222.16,
      description: 'Private meal',
      primaryAccountId: 'cash'
    });
    expect(JSON.stringify(explicit)).not.toContain('secret');
    expect(JSON.stringify(await read())).not.toContain('Private meal');
    expect((await post(w, rows(data)[0])).error.code).toBe('notes_changed');
    await apply('remove', { entryId: second.entryId });
    expect((await read()).ready).toBe(1);
    expect(w.transactions).toHaveLength(0);
  });

  it('stages two rows atomically and reconciles projected IDs, edits and recovery after saving and reloading', async () => {
    const data = await review(source + '\n₱230 food cash');
    const actions = rows(data);
    const result = await post(w, ...actions);
    expect(result.error).toBeUndefined();
    expect(result.changes).toHaveLength(2);
    expect((await read()).pending).toBe(2);
    const html = serializeWorkbookForSave(result.workbook, { rejectInvalid: true }).html;
    const saved = deserializeWorkbookFromFile(html, { rejectInvalid: true }).workbook;
    expect(saved.transactions.map((t) => t.amount)).toEqual([180, 230]);
    const latest = await read(saved);
    expect(latest).toMatchObject({ pending: 0, posted: 2 });
    expect(latest.entries.map((r) => r.transactionId)).toEqual(saved.transactions.map((t) => t.id));
    expect((await post(saved, actions[0])).ok).toBe(false);
    expect((await post(w, actions[0], actions[0])).ok).toBe(false);
    writeNotesDraft(saved.id, readNotesDraft(saved));
    const delta = JSON.parse(JSON.stringify(encodeChatChanges(result.changes)));
    const undo = replayChatRevision(saved, delta.revisions.at(-1), true);
    expect(undo.conflicts).toEqual([]);
    expect(await read(undo.workbook)).toMatchObject({ pending: 1, posted: 1, ready: 1 });
    const pending = await read(undo.workbook, { includeText: true });
    expect(pending.entries.at(-1).amount).toBe(230);
    await apply('clear', {}, saved);
    expect(saved.transactions).toHaveLength(2);
  });

  it('requires review of ambiguous fields, prevents double retries and rejects unrelated edits', async () => {
    const data = await review(today + '\nfood cash 180 or 160?');
    expect(data.ready).toBe(0);
    expect((await post(w, ...rows(data))).ok).toBe(false);
    const { entryId } = data.entries[0];
    for (const fields of [
      { description: 'meal' },
      { amount: 5.009 },
      { amount: '100' },
      { allowDuplicate: true },
      { amount: 10, categoryId: 'bogus' }
    ]) {
      const attempt = await changeChatNotes(
        w,
        { operation: 'edit', entryId, fields, notesRevision: data.notesRevision },
        { ...context, requestId: crypto.randomUUID() }
      );
      expect(attempt.ok).toBe(false);
    }
    await apply('edit', { entryId, fields: { amount: 160 } });
    expect((await read()).ready).toBe(1);
    await apply('append', { text: '₱10 food cash' });
    expect((await post(w, ...rows(await read()))).ok).toBe(false);
  });

  it('requires explicit confirmation for another matching transaction and tracks only the new posting', async () => {
    const data = await review();
    const first = await post(w, ...rows(data));
    expect(first.ok).toBe(true);
    const ledger = first.workbook;
    await apply('clear', {}, ledger);
    await apply('append', { text: source }, ledger);
    await apply('review', {}, ledger);
    const second = await read(ledger);
    const { entryId } = second.entries[0];
    expect(second.ready).toBe(0);
    expect((await post(ledger, ...rows(second))).ok).toBe(false);
    expect(
      (
        await changeChatNotes(
          ledger,
          {
            operation: 'edit',
            entryId,
            notesRevision: second.notesRevision,
            fields: { amount: 180 }
          },
          { ...context, requestId: 'edit' }
        )
      ).error.code
    ).toBe('duplicate_review');
    await apply('edit', { entryId, confirmDuplicate: true }, ledger);
    const confirmed = await post(ledger, ...rows(await read(ledger)));
    expect(confirmed.error).toBeUndefined();
    expect(confirmed.workbook.transactions).toHaveLength(2);
    expect((await read(confirmed.workbook)).entries).toHaveLength(1);
  });

  it('does not overwrite local changes, changed workbooks, damaged storage, busy UI or quota failures', async () => {
    const { notesRevision } = await read();
    const args = { operation: 'append', text: source, notesRevision };
    const ctx = { ...context, requestId: 'stable' };
    expect((await changeChatNotes(w, args, { ...ctx, isCurrent: () => false })).error.code).toBe(
      'notes_changed'
    );
    window.addEventListener(NOTES_BEFORE_CHANGE, (e) => e.preventDefault(), { once: true });
    expect((await changeChatNotes(w, args, ctx)).error.code).toBe('notes_busy');
    const first = await changeChatNotes(w, args, ctx);
    expect(first.ok).toBe(true);
    expect((await changeChatNotes(w, args, ctx)).result).toMatchObject({
      replayed: true,
      recoveryId: first.result.recoveryId
    });
    expect((await changeChatNotes(w, { ...args, text: 'other' }, ctx)).error.code).toBe(
      'request_conflict'
    );
    const current = await read();
    const inflight = changeChatNotes(
      w,
      { ...args, notesRevision: current.notesRevision },
      { ...ctx, requestId: 'changed' }
    );
    writeNotesDraft(w.id, { ...readNotesDraft(w), text: 'local edit' });
    expect((await inflight).error.code).toBe('notes_changed');
    const latest = await read();
    const undo = await changeChatNotes(
      w,
      {
        operation: 'undo',
        notesRevision: latest.notesRevision,
        recoveryId: first.result.recoveryId
      },
      { ...ctx, requestId: 'undo' }
    );
    expect(undo.error.code).toBe('undo_conflict');
    const blocked = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    expect(
      (
        await changeChatNotes(
          w,
          { ...args, notesRevision: latest.notesRevision },
          { ...ctx, requestId: 'failed' }
        )
      ).ok
    ).toBe(false);
    expect(readNotesDraft(w).text).toBe('local edit');
    blocked.mockRestore();
    window.localStorage.setItem(draftKey(w.id), 'broken');
    expect((await changeChatNotes(w, args, ctx)).ok).toBe(false);
    expect(window.localStorage.getItem(draftKey(w.id))).toBe('broken');
  });
});
