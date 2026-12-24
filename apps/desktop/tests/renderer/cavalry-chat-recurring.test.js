import { describe, expect, it } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { serializeWorkbookForSave, deserializeWorkbookFromFile } from '@cavalry/finance-core';
import {
  listChatActions,
  prepareChatPlan
} from '../../src/renderer/features/assistant/cavalry-chat-plans.js';
import { prepareChatEntries } from '../../src/renderer/features/assistant/cavalry-chat-entries.js';
import { encodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';

const today = '2026-09-10';
const clock = () => {
  let n = 0;
  return {
    today,
    services: {
      today: () => today,
      now: () => today + 'T04:05:06Z',
      createId: (prefix) => prefix + '-' + ++n
    }
  };
};
const action = (name, args) => ({ name, arguments: args });
const bill = {
  name: 'Cinema',
  kind: 'subscription',
  category: 'subscriptions',
  account: 'bank',
  dueDate: today,
  amount: 300,
  note: 'Private memo'
};
const series = { bill: 'Cinema', scope: 'series' };
const due = { bill: 'Cinema', occurrenceDate: today };
const discover = (workbook, args = {}) =>
  listChatActions(workbook, { names: ['reconcile_bill'], ...args }, { today }).result;
const month = (monthKey = '2026-10') => ({ bill: 'Cinema', scope: 'month', monthKey });
const run = (context, w, ...actions) => prepareChatPlan(w, { actions }, context);
const staged = async (context, w, ...actions) => {
  const result = await run(context, w, ...actions);
  expect(result.error).toBeUndefined();
  expect(result.ok).toBe(true);
  return result;
};
const reload = (workbook) =>
  deserializeWorkbookFromFile(serializeWorkbookForSave(workbook, { rejectInvalid: true }).html, {
    rejectInvalid: true
  }).workbook;

describe('Cavalry Chat tracker commands', () => {
  it('edits, skips, stops and resumes a series without changing earlier occurrences or returning its notes', async () => {
    const context = clock();
    const w = makeBasicSpendingWorkbook();
    const r = await staged(
      context,
      w,
      action('create_bill', bill),
      action('update_bill', { ...month(), amount: 345, dueDate: '2026-10-12' }),
      action('archive_bill', month('2026-11')),
      action('archive_bill', { bill: 'Cinema', scope: 'from_month', monthKey: '2027-01' })
    );
    const list = (m) => discover(r.workbook, { month: m }).occurrences.items;
    expect(list('2026-09')[0]).toMatchObject({ amount: 300, occurrenceDate: today });
    expect(list('2026-10')[0]).toMatchObject({ amount: 345, occurrenceDate: '2026-10-12' });
    expect(list('2026-11')).toEqual([]);
    expect(list('2026-12')).toHaveLength(1);
    expect(list('2027-01')).toEqual([]);
    expect(JSON.stringify(discover(r.workbook))).not.toContain('Private memo');
    const restored = await staged(
      context,
      r.workbook,
      action('restore_bill', month('2026-11')),
      action('restore_bill', { bill: 'Cinema', scope: 'from_month', monthKey: '2027-01' }),
      action('archive_bill', series)
    );
    expect(discover(restored.workbook).trackers).toEqual([]);
    expect(discover(restored.workbook, { names: ['restore_bill'] }).trackers[0].name).toBe(
      'Cinema'
    );
    const saved = await staged(
      context,
      restored.workbook,
      action('restore_bill', series),
      action('update_bill', { ...series, note: '', account: '' })
    );
    expect(saved.workbook.recurringItems[0]).toMatchObject({ note: '', accountId: '' });
    expect(discover(saved.workbook, { month: '2027-01' }).occurrences.items).toHaveLength(1);
    expect(discover(saved.workbook, { month: '2026-11' }).occurrences.items).toHaveLength(1);
    expect(w.recurringItems).toBeUndefined();
  });

  it('records partial and remaining payments with exact occurrence links, prevents repeats and supports undo after reload', async () => {
    const context = clock();
    const w = makeBasicSpendingWorkbook();
    const r = await staged(
      context,
      w,
      action('create_bill', bill),
      action('pay_bill', { ...due, date: today, amount: 120 })
    );
    expect(discover(r.workbook).occurrences.items[0]).toMatchObject({
      remaining: 180,
      status: 'Partial'
    });
    const result = await staged(
      context,
      r.workbook,
      action('pay_bill', { ...due, date: '2026-09-11' })
    );
    const saved = reload(result.workbook);
    expect(saved.transactions.at(-1)).toMatchObject({
      amount: 180,
      recurringItemId: r.workbook.recurringItems[0].id,
      recurringOccurrenceDate: today
    });
    expect(discover(saved).occurrences.items[0]).toMatchObject({ status: 'Paid', remaining: 0 });
    const retry = await staged(context, saved, action('pay_bill', { ...due, date: today }));
    expect(retry.changes).toHaveLength(0);
    expect(retry.result.actions[0].already_recorded).toBe(true);
    const undo = replayChatRevision(
      saved,
      JSON.parse(JSON.stringify(encodeChatChanges(result.changes))).revisions[0],
      true
    );
    expect(undo.conflicts).toEqual([]);
    expect(discover(undo.workbook).occurrences.items[0].remaining).toBe(180);
  });

  it('requires all matching IDs for a third identical partial payment on the same day', async () => {
    const context = clock();
    const payment = (extra = {}) =>
      action('pay_bill', { ...due, date: today, amount: 100, ...extra });
    const first = await staged(
      context,
      makeBasicSpendingWorkbook(),
      action('create_bill', bill),
      payment()
    );
    const firstId = first.workbook.transactions.at(-1).id;
    expect(await run(context, first.workbook, payment())).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', candidateIds: [firstId] }
    });
    const pending = await run(
      context,
      first.workbook,
      payment({ confirmedDuplicateId: firstId }),
      payment()
    );
    expect(pending.error.candidateIds).toEqual([firstId]);
    expect(pending).not.toHaveProperty('changes');
    const second = await staged(
      context,
      first.workbook,
      payment({ confirmedDuplicateId: firstId })
    );
    const saved = reload(second.workbook);
    expect(discover(saved).occurrences.items[0]).toMatchObject({
      status: 'Partial',
      remaining: 100
    });
    const ids = saved.recurringReconciliations.map((record) => record.transactionId);
    expect(ids).toHaveLength(2);
    expect(await run(context, saved, payment())).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', candidateIds: ids }
    });
    for (const incomplete of [
      { confirmedDuplicateId: firstId },
      { confirmedDuplicateIds: [firstId, 'missing'] }
    ])
      expect(await run(context, saved, payment(incomplete))).toMatchObject({
        ok: false,
        error: { code: 'invalid_duplicate_confirmation', candidateIds: ids }
      });
    const third = await staged(context, saved, payment({ confirmedDuplicateIds: ids }));
    const completed = reload(third.workbook);
    expect(completed.recurringReconciliations).toHaveLength(3);
    expect(discover(completed).occurrences.items[0]).toMatchObject({
      status: 'Paid',
      remaining: 0
    });
    expect((await staged(context, completed, payment())).changes).toEqual([]);
  });

  it.each([
    ['credit-card', 'subscriptions', 'expense_charged'],
    ['credit-card', 'credit-card-payment', 'debt_payment']
  ])('records %s payments in %s with linked postings', async (account, category, template) => {
    const context = clock();
    const w = makeBasicSpendingWorkbook();
    const r = await staged(
      context,
      w,
      action('create_bill', { ...bill, account, category, kind: 'bill' }),
      action('pay_bill', {
        ...due,
        date: today,
        ...(template === 'debt_payment' ? { account: 'bank' } : {})
      })
    );
    expect(r.workbook.transactions.at(-1).template).toBe(template);
    expect(discover(r.workbook).occurrences.items[0].status).toBe('Paid');
  });

  it('links, unlinks, confirms and reverses a real posting without adding a second row', async () => {
    const ctx = clock();
    const input = {
      date: today,
      template: 'expense_paid',
      amount: 300,
      description: 'Cinema',
      category: 'subscriptions',
      primaryAccount: 'bank'
    };
    const base = prepareChatEntries(
      makeBasicSpendingWorkbook(),
      { entries: [input] },
      ctx
    ).workbook;
    const transactionId = base.transactions.at(-1).id;
    const match = (decision) => action('reconcile_bill', { ...due, transactionId, decision });
    const link = await staged(ctx, base, action('create_bill', bill), match('link'));
    expect(link.workbook.transactions.at(-1).recurringOccurrenceDate).toBe(today);
    const cleared = await staged(ctx, link.workbook, match('unlink'));
    expect(cleared.workbook.recurringReconciliations).toEqual([]);
    expect(cleared.workbook.transactions.at(-1).recurringItemId).toBe('');
    const confirmed = await staged(ctx, cleared.workbook, match('confirm'));
    expect(discover(confirmed.workbook).occurrences.items[0]).toMatchObject({
      status: 'Paid',
      transactionId
    });
    const rejected = await staged(ctx, confirmed.workbook, match('undo'));
    expect(rejected.workbook.recurringReconciliations[0].decision).toBe('rejected');
    expect(rejected.workbook.transactions).toHaveLength(base.transactions.length);
    const tracked = await staged(
      ctx,
      base,
      action('track_transaction', { transactionId, kind: 'subscription', frequency: 'Monthly' })
    );
    expect(tracked.workbook.transactions.at(-1).recurringItemId).toBe(
      tracked.workbook.recurringItems[0].id
    );
  });

  it('surfaces recurring evidence and requires review before recording a possible duplicate', async () => {
    const context = clock();
    const entry = {
      template: 'expense_paid',
      amount: 302,
      description: 'Streaming service',
      category: 'subscriptions',
      primaryAccount: 'bank'
    };
    const charges = ['2026-07-11', '2026-08-11', '2026-09-09'].map((date) => ({ ...entry, date }));
    const payments = prepareChatEntries(
      makeBasicSpendingWorkbook(),
      { entries: charges },
      context
    ).workbook;
    const transactionId = payments.transactions.at(-1).id;
    const candidates = discover(payments, { names: ['track_transaction'] }).recurring_candidates;
    expect(
      candidates.items.some((candidate) => candidate.transactionIds.includes(transactionId))
    ).toBe(true);
    const tracker = await staged(context, payments, action('create_bill', bill));
    const row = discover(tracker.workbook).occurrences.items[0];
    expect(row).toMatchObject({ candidateId: transactionId, status: 'Review match' });
    const payment = action('pay_bill', { ...due, date: today });
    expect((await run(context, tracker.workbook, payment)).error.code).toBe('review_match');
    const rejected = await staged(
      context,
      tracker.workbook,
      action('reconcile_bill', { ...due, transactionId, decision: 'reject' })
    );
    expect(discover(rejected.workbook).occurrences.items[0].candidateId).toBeUndefined();
    const final = await staged(context, rejected.workbook, payment);
    expect(discover(final.workbook).occurrences.items[0]).toMatchObject({ status: 'Paid' });
  });

  it('rejects ambiguous trackers, unscheduled dates and invalid edits atomically', async () => {
    const ctx = clock();
    const w = makeBasicSpendingWorkbook();
    for (const invalid of [
      action('pay_bill', { ...due, occurrenceDate: '2026-09-11', date: today }),
      action('reconcile_bill', { ...due, transactionId: 'unknown', decision: 'link' }),
      action('update_bill', { ...month(), dueDate: '2027-10-01' }),
      action('archive_bill', { ...series, monthKey: '2026-10' }),
      action('restore_bill', series),
      action('create_bill', { ...bill, allowDuplicate: true }),
      action('update_bill', { ...series, account: 'foo' }),
      action('update_bill', { ...series, amount: 0.001 })
    ]) {
      expect((await run(ctx, w, action('create_bill', bill), invalid)).ok).toBe(false);
    }
    expect(w.recurringItems).toBeUndefined();
  });
});
