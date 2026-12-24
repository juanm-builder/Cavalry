import { describe, expect, it } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { introducesBrokenLinks } from '../../src/renderer/features/assistant/cavalry-chat-dependencies.js';
import { encodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';

function fixture() {
  const w = makeBasicSpendingWorkbook();
  const tx = w.transactions[0];
  w.counterparties = [{ id: 'merchant' }];
  w.recurringItems = [
    {
      id: 'bill',
      categoryId: 'food',
      accountId: 'cash',
      counterpartyId: 'merchant',
      scheduleChanges: { '2026-09': { categoryId: 'subscriptions' } },
      monthOverrides: { '2026-10': { accountId: 'bank' } }
    }
  ];
  tx.recurringItemId = 'bill';
  tx.recurringOccurrenceDate = tx.date;
  w.recurringReconciliations = [
    {
      id: 'match',
      decision: 'matched',
      transactionId: tx.id,
      recurringItemId: 'bill',
      occurrenceDate: tx.date,
      allocatedBaseAmount: tx.baseAmount
    }
  ];
  w.sheets = [
    {
      id: 's',
      budgets: [{ categoryId: 'food' }],
      budgetLineItems: [{ id: 'line', categoryId: 'food', accountId: 'cash' }]
    }
  ];
  return w;
}

describe('Cavalry Chat dependency-safe undo', () => {
  it.each([
    (w) => (w.recurringItems = []),
    (w) => w.transactions.shift(),
    (w) => (w.recurringReconciliations[0].transactionId = 'missing'),
    (w) => (w.recurringReconciliations[0].recurringItemId = 'missing'),
    (w) => (w.transactions[0].recurringItemId = 'missing'),
    (w) => (w.transactions[0].lines[0].baseAmount += 1),
    (w) => (w.transactions[0].counterpartyId = 'missing'),
    (w) => (w.recurringItems[0].monthOverrides['2026-10'].accountId = 'missing'),
    (w) => (w.recurringItems[0].scheduleChanges['2026-09'].categoryId = 'missing'),
    (w) => (w.sheets[0].budgetLineItems[0].accountId = 'missing'),
    (w) => (w.sheets[0].budgets[0].categoryId = 'missing'),
    (w) => (w.counterparties = []),
    (w) => (w.transactions[0].categorySplits = [{ categoryId: 'missing', amount: 10 }]),
    (w) => (w.recurringReconciliations[0].allocatedBaseAmount += 0.01)
  ])('rejects newly broken references or invariants %#', (edit) => {
    const before = fixture();
    const after = structuredClone(before);
    edit(after);
    expect(introducesBrokenLinks(before, after)).toBe(true);
    expect(introducesBrokenLinks(after, before)).toBe(false);
  });
  it('allows pre-existing damage and a direct link with one allocation, catches a second allocation or worsening excess', () => {
    const before = fixture();
    const after = structuredClone(before);
    expect(introducesBrokenLinks(before, after)).toBe(false);
    after.recurringReconciliations.push({
      ...after.recurringReconciliations[0],
      id: 'extra',
      allocatedBaseAmount: 0.02
    });
    expect(introducesBrokenLinks(before, after)).toBe(true);
    const older = structuredClone(after);
    older.recurringReconciliations[1].allocatedBaseAmount = 0.01;
    expect(introducesBrokenLinks(older, after)).toBe(true);
    expect(introducesBrokenLinks(after, older)).toBe(false);
    older.transactions[0].lines[0].accountId = 'legacy';
    const renamed = { ...older, name: 'Unrelated rename' };
    expect(introducesBrokenLinks(older, renamed)).toBe(false);
  });
  it('blocks a conflict-free undo when a later bill now depends on a new account', () => {
    const w = fixture();
    const account = { ...w.accounts[0], id: 'added-later' };
    const after = { ...w, accounts: [...w.accounts, account] };
    const delta = encodeChatChanges([{ before: w, after }]);
    const current = {
      ...after,
      recurringItems: [{ ...after.recurringItems[0], accountId: account.id }]
    };
    const reverse = replayChatRevision(current, delta.revisions[0], true);
    expect(reverse.conflicts).toEqual([]);
    expect(introducesBrokenLinks(current, reverse.workbook)).toBe(true);
  });
});
