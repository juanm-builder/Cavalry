// @vitest-environment jsdom

import { readFileSync } from 'node:fs';
import { URL as FileURL } from 'node:url';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deserializeWorkbookFromFile, serializeWorkbookForSave } from '@cavalry/finance-core';
import { commitAssistantCommandResultDurably } from '../../src/renderer/app/assistant-command-commit.js';
import { runChatRequest, useCavalryChat } from '../../src/renderer/app/use-cavalry-chat.js';
import { decodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';

const demo = readFileSync(
  new FileURL('../../../../examples/workbooks/chat-demo.html', import.meta.url),
  'utf8'
);
const coffee = {
  source: 'receipt',
  description: 'Demo Coffee',
  payee: 'Demo Coffee',
  template: 'expense_paid',
  reference: 'DEMO-COFFEE-01',
  date: '2026-12-03',
  primaryAccount: 'demo_gcash',
  category: 'Dining',
  amount: 180
};
const record = { entries: [coffee] };
const stale = { ok: false, error: { code: 'workbook_changed' } };

function harness() {
  const workbook = deserializeWorkbookFromFile(demo, { rejectInvalid: true }).workbook;
  const workbookRef = { current: workbook };
  const companion = { chat: vi.fn(async () => ({ ok: true })) };
  let counter = 0;
  const services = {
    today: () => '2026-12-19',
    now: () => '2026-12-19T19:00:00.000Z', // Already December 20 in the workbook timezone.
    createId: (prefix) => prefix + '-test-' + ++counter
  };
  const save = vi.fn(async (candidate) => {
    const { html } = serializeWorkbookForSave(candidate, { rejectInvalid: true });
    deserializeWorkbookFromFile(html, { rejectInvalid: true });
    return { ok: true };
  });
  const commit = vi.fn((candidate) =>
    commitAssistantCommandResultDurably({
      result: candidate,
      currentWorkbook: workbookRef.current,
      saveWorkbook: save,
      now: services.now,
      applyCommandResult: async (result) => result,
      updateCurrentWorkbook: (next) => {
        workbookRef.current = next;
      }
    })
  );
  const ports = { companion, workbookRef, services, commit };
  const request = (name, args = {}, revision) => ({
    id: 'test-' + ++counter,
    workbookId: workbook.id,
    name,
    args,
    revision
  });
  const run = (...args) => runChatRequest(request(...args), ports);
  const context = async () => (await run('get_workbook_context')).result;
  const post = async () => run('record_transactions', record, (await context()).revision);
  return {
    workbook,
    workbookRef,
    ports,
    chat: companion.chat,
    commit,
    save,
    request,
    run,
    post,
    context
  };
}

afterEach(cleanup);

describe('Cavalry chat request orchestration', () => {
  it.each([
    [{ fileSyncPending: true }, 'file_sync_pending'],
    [{ fileUpdated: false }, 'local_recovery']
  ])(
    'preserves storage limitations following a verified local save (%o)',
    async (flags, storage) => {
      const h = harness();
      h.save.mockResolvedValueOnce({ ok: true, durable: true, ...flags });
      expect(await h.post()).toEqual({ ok: true, result: { changed: true, storage } });
    }
  );

  it('answers in workbook time with the same revision until the workbook changes, without saving or journaling reads', async () => {
    const h = harness();
    const first = await h.context();
    expect(first).toMatchObject({
      workbook_id: h.workbook.id,
      today: '2026-12-20',
      revision: expect.any(String)
    });
    expect(await h.context()).toEqual(first);
    const spending = await h.run('analyze_spending', {
      start_date: '2026-09-01',
      end_date: '2026-11-30'
    });
    expect(spending.result).toMatchObject({
      revision: first.revision,
      totals: { spending: 72165 }
    });
    expect(await h.run('find_transactions', { start_date: '2026-12-01' })).toMatchObject({
      ok: true,
      result: { revision: first.revision, matched: 0, transactions: [] }
    });
    expect(await h.run('list_financial_actions', { names: ['set_budget'] })).toMatchObject({
      ok: true,
      result: { actions: [{ name: 'set_budget' }] }
    });
    expect(h.chat).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it('refuses a stale revision, wrong workbook, closed workbook and unknown write before preparing', async () => {
    const h = harness();
    const { revision } = await h.context();
    expect(await h.run('delete_workbook', {}, revision)).toMatchObject({
      ok: false,
      error: { code: 'unknown_tool' }
    });
    expect(await h.run('record_transactions', record)).toMatchObject(stale);
    h.workbookRef.current = { ...h.workbook };
    expect((await h.context()).revision).not.toBe(revision);
    for (const [name, args] of [
      ['record_transactions', record],
      ['delete_transactions', { transactionIds: [h.workbook.transactions[0].id] }],
      ['undo_change', {}],
      ['apply_financial_actions', {}]
    ]) {
      expect(await h.run(name, args, revision)).toMatchObject(stale);
    }
    h.workbookRef.current = { ...h.workbook, id: 'another' };
    expect(await h.run('get_workbook_context')).toMatchObject(stale);
    h.workbookRef.current = null;
    expect(await h.run('get_workbook_context')).toMatchObject(stale);
    expect(h.chat).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
  });

  it('journals each validated edit before one durable save, skips repeats, and returns a new revision after correction', async () => {
    const h = harness();
    const original = await h.context();
    expect(await h.post()).toEqual({ ok: true, result: { changed: true } });
    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.chat).toHaveBeenCalledBefore(h.commit);
    expect(h.commit).toHaveBeenCalledBefore(h.save);
    const [prepared] = h.chat.mock.calls[0];
    expect(prepared.action).toBe('prepare');
    const [{ after, before, transactionId }] = decodeChatChanges(prepared.delta);
    expect(before).toEqual(h.workbook);
    expect(after.transactions.at(-1)).toMatchObject({
      id: transactionId,
      amount: 180,
      categoryId: 'demo_category_dining'
    });
    expect(prepared.receipt.transactions).toMatchObject([
      { transactionId, amount: 180, category: 'Dining' }
    ]);
    expect(JSON.stringify(prepared.receipt)).not.toContain('DEMO-COFFEE-01');
    const posted = await h.context();
    expect(posted.revision).not.toBe(original.revision);
    expect(await h.post()).toMatchObject({
      ok: true,
      result: {
        changed: false,
        transactions: [],
        skipped: [{ transactionId, reason: 'duplicate' }]
      }
    });
    expect(
      await h.run('update_transaction', { transactionId, amount: 180 }, posted.revision)
    ).toMatchObject({
      ok: true,
      result: { changed: false, skipped: [{ reason: 'unchanged' }] }
    });
    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.save).toHaveBeenCalledOnce();
    expect(
      await h.run('update_transaction', { transactionId, amount: 200 }, posted.revision)
    ).toMatchObject({ ok: true, result: { changed: true } });
    expect(h.save).toHaveBeenCalledTimes(2);
    expect(h.workbookRef.current.transactions).toHaveLength(h.workbook.transactions.length + 1);
    expect(h.workbookRef.current.transactions.at(-1)).toMatchObject({
      id: transactionId,
      amount: 200,
      baseAmount: 200,
      lines: [{ amount: 200 }, { amount: 200 }]
    });
    expect((await h.context()).revision).not.toBe(posted.revision);
    expect(
      await h.run('update_transaction', { transactionId, amount: 300 }, posted.revision)
    ).toMatchObject(stale);
    expect(h.commit).toHaveBeenCalledTimes(2);
  });

  it('finds a saved posting and refuses to remove it without a valid target and recovery point', async () => {
    const h = harness();
    await h.post();
    const query = { query: 'Demo Coffee', start_date: coffee.date, end_date: coffee.date };
    const { transactions, revision } = (await h.run('find_transactions', query)).result;
    expect(transactions).toHaveLength(1);
    const transactionId = transactions[0].id;
    const remove = (transactionIds) => h.run('delete_transactions', { transactionIds }, revision);
    expect(await remove([transactionId, 'missing'])).toMatchObject({
      ok: false,
      error: { code: 'invalid_target', row: 2 }
    });
    expect(h.chat).toHaveBeenCalledOnce();
    const refusal = { ok: false, error: { code: 'journal_failed' } };
    h.chat.mockResolvedValueOnce(refusal);
    expect(await remove([transactionId])).toEqual(refusal);
    expect(h.save).toHaveBeenCalledOnce();
    expect((await h.run('find_transactions', query)).result.transactions).toEqual(transactions);
    expect(await remove([transactionId])).toEqual({ ok: true, result: { changed: true } });
    const [prepared] = h.chat.mock.calls.at(-1);
    expect(prepared.receipt.transactions).toMatchObject([
      { transactionId, operation: 'delete_transaction' }
    ]);
    const [change] = decodeChatChanges(prepared.delta);
    expect(change.before.transactions.at(-1).id).toBe(transactionId);
    expect(change.after.transactions).toEqual(h.workbook.transactions);
    expect((await h.run('find_transactions', query)).result.matched).toBe(0);
    expect(await remove([transactionId])).toMatchObject(stale);
    expect(h.save).toHaveBeenCalledTimes(2);
  });

  it('stages dependent financial actions as distinct revisions in one commit and rejects a bad batch intact', async () => {
    const h = harness();
    const { revision } = await h.context();
    const create = { name: 'create_category', arguments: { name: 'Coffee', type: 'expense' } };
    const budget = {
      name: 'set_budget',
      arguments: { month: '2026-12', category: 'Coffee', operation: 'create', planned: 600 }
    };
    expect(
      await h.run(
        'apply_financial_actions',
        { actions: [create, { name: 'delete_category', arguments: { category: 'Coffee' } }] },
        revision
      )
    ).toMatchObject({ ok: false });
    expect(h.workbookRef.current.categories.some((row) => row.name === 'Coffee')).toBe(false);
    expect(h.chat).not.toHaveBeenCalled();
    expect(
      await h.run('apply_financial_actions', { actions: [create, budget] }, revision)
    ).toMatchObject({ ok: true, result: { changed: true } });
    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.chat.mock.calls[0][0].delta.revisions).toHaveLength(2);
    expect(h.save).toHaveBeenCalledOnce();
    const { categories, sheets } = h.workbookRef.current;
    const categoryId = categories.find((row) => row.name === 'Coffee').id;
    expect(sheets.find((sheet) => sheet.monthKey === '2026-12').budgets).toMatchObject([
      { categoryId, planned: 600 }
    ]);
  });

  it('never commits after preparation fails or the open workbook changes while waiting', async () => {
    const h = harness();
    const refusal = { ok: false, error: { code: 'journal_failed', message: 'No recovery point.' } };
    h.chat.mockResolvedValueOnce(refusal);
    expect(await h.post()).toEqual(refusal);
    h.chat.mockImplementationOnce(async () => {
      h.workbookRef.current = { ...h.workbook, updatedAt: 'newer' };
      return { ok: true };
    });
    expect(await h.post()).toMatchObject(stale);
    expect(h.workbookRef.current.updatedAt).toBe('newer');
    expect(h.commit).not.toHaveBeenCalled();
    expect(h.save).not.toHaveBeenCalled();
  });

  it.each([
    [
      'commit failed',
      { commitStatus: 'failed', verificationStatus: 'verified', persistence: { durable: true } }
    ],
    [
      'unverified',
      { commitStatus: 'committed', verificationStatus: 'failed', persistence: { durable: true } }
    ],
    [
      'no durable save',
      { commitStatus: 'committed', verificationStatus: 'verified', persistence: { durable: false } }
    ],
    ['lost reply', null]
  ])('reports an uncertain save after preparation when %s', async (_reason, outcome) => {
    const h = harness();
    if (outcome) h.commit.mockResolvedValueOnce(outcome);
    else h.commit.mockRejectedValueOnce(new Error('private storage diagnostic'));
    const result = await h.post();
    expect(result).toMatchObject({ ok: false, error: { code: 'save_uncertain' } });
    expect(JSON.stringify(result)).not.toContain('private storage diagnostic');
    expect(h.chat).toHaveBeenCalledOnce();
    expect(h.commit).toHaveBeenCalledOnce();
  });

  it('uses the host preview for undo, checks it, and journals the undo before saving', async () => {
    const h = harness();
    await h.post();
    const { revision } = await h.context();
    const [first] = h.chat.mock.calls[0];
    const restored = replayChatRevision(h.workbookRef.current, first.delta.revisions[0], true);
    expect(restored.conflicts).toEqual([]);
    const undo = h.request('undo_change', { revision_id: 'revision-1' }, revision);
    h.chat.mockResolvedValueOnce({
      ok: true,
      workbook: restored.workbook,
      revisionIds: ['revision-1']
    });
    const posted = h.workbookRef.current;
    expect(await runChatRequest(undo, h.ports)).toMatchObject({
      ok: true,
      result: { changed: true }
    });
    expect(h.chat).toHaveBeenNthCalledWith(2, { action: 'undo', id: undo.id, workbook: posted });
    expect(h.chat).toHaveBeenNthCalledWith(3, {
      action: 'prepare',
      id: undo.id,
      receipt: { undone: ['revision-1'] }
    });
    expect(h.workbookRef.current.transactions).toEqual(h.workbook.transactions);
    expect(h.save).toHaveBeenCalledTimes(2);
  });

  it('keeps later Advisor replies out of both recovery calls and retains them on undo', async () => {
    const h = harness();
    const messages = [
      { text: 'Private reply', references: [{ token: 'Cash', source_refs: ['account:cash'] }] }
    ];
    h.workbookRef.current = { ...h.workbook, advisorThreads: [{ id: 'chat', messages }] };
    expect((await h.post()).ok).toBe(true);
    const latest = [{ id: 'chat', messages: [...messages, { text: 'Later reply' }] }];
    h.workbookRef.current = { ...h.workbookRef.current, advisorThreads: latest };
    h.chat.mockImplementationOnce(async ({ workbook }) => {
      const revision = h.chat.mock.calls[0][0].delta.revisions[0];
      const restored = replayChatRevision(workbook, revision, true);
      return { ok: true, workbook: restored.workbook, revisionIds: ['first'] };
    });
    const result = await h.run(
      'undo_change',
      { revision_id: 'first' },
      (await h.context()).revision
    );
    expect(result.ok).toBe(true);
    expect(JSON.stringify(h.chat.mock.calls)).not.toMatch(/Private reply|Later reply/);
    expect(h.workbookRef.current.advisorThreads).toEqual(latest);
    expect(h.workbookRef.current.transactions).toEqual(h.workbook.transactions);
  });

  it('rejects an undo conflict, a ledger with missing accounts, and replacement during undo preview', async () => {
    const h = harness();
    const { revision } = await h.context();
    const conflict = { ok: false, error: { code: 'undo_conflict' } };
    h.chat.mockResolvedValueOnce(conflict);
    expect(await h.run('undo_change', {}, revision)).toEqual(conflict);
    h.chat.mockResolvedValueOnce({
      ok: true,
      workbook: { ...h.workbook, accounts: [] },
      revisionIds: ['r1']
    });
    expect(await h.run('undo_change', {}, revision)).toMatchObject(conflict);
    h.chat.mockImplementationOnce(async () => {
      h.workbookRef.current = { ...h.workbook };
      return { ok: true, workbook: h.workbook, revisionIds: ['r1'] };
    });
    expect(await h.run('undo_change', {}, revision)).toMatchObject(stale);
    expect(h.chat.mock.calls.every(([message]) => message.action === 'undo')).toBe(true);
    expect(h.commit).not.toHaveBeenCalled();
  });
});

describe('useCavalryChat', () => {
  it('binds the selected workbook, toggles its grant, responds to requests and unregisters on unmount', async () => {
    const h = harness();
    const unsubscribe = vi.fn();
    let listener;
    h.ports.companion.onChatRequest = vi.fn((handler) => {
      listener = handler;
      return unsubscribe;
    });
    h.chat.mockImplementation(async (message) => ({
      ok: true,
      connected: message.enable === true
    }));
    const { result, rerender, unmount } = renderHook(
      (workbook) => useCavalryChat({ ...h.ports, workbook }),
      { initialProps: h.workbook }
    );
    await waitFor(() => expect(result.current.busy).toBe(false));
    expect(result.current.connected).toBe(false);
    expect(h.chat).toHaveBeenCalledWith({
      action: 'bind',
      workbookId: h.workbook.id,
      enable: undefined
    });
    await act(async () => result.current.toggle());
    expect(result.current.connected).toBe(true);
    await act(async () => result.current.openChat());
    expect(h.chat).toHaveBeenLastCalledWith({ action: 'open-chat', workbookId: h.workbook.id });
    expect(result.current.lastRead).toBeFalsy();
    const request = h.request('get_workbook_context');
    request.id = 'f8237e72-9439-497b-8914-8bc59a97edbb';
    await act(async () => listener(request));
    const proof = { code: 'F8237E72', at: h.ports.services.now(), kind: 'Accounts' };
    expect(result.current.lastRead).toEqual(proof);
    expect(h.chat.mock.lastCall[0].response.result.live_read).toEqual(proof);
    expect(h.chat).toHaveBeenLastCalledWith({
      action: 'respond',
      id: request.id,
      response: expect.objectContaining({ ok: true })
    });
    await act(async () => result.current.toggle());
    expect(result.current.connected).toBe(false);
    expect(result.current.lastRead).toBeNull();
    const other = { ...h.workbook, id: 'other', name: 'Second workbook' };
    h.workbookRef.current = other;
    await act(async () => rerender(other));
    expect(result.current).toMatchObject({ connected: false, name: other.name });
    expect(h.chat).toHaveBeenLastCalledWith({
      action: 'bind',
      workbookId: other.id,
      enable: undefined
    });
    await listener(request);
    expect(h.chat).toHaveBeenLastCalledWith({
      action: 'respond',
      id: request.id,
      response: expect.objectContaining({ ok: false })
    });
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
