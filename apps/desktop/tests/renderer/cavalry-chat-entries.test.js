import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  buildMonthlyCashFlowReport,
  confirmRecurringReconciliationCommand,
  createWorkbook,
  deserializeWorkbookFromFile,
  getAccountBalanceSnapshotAsOf,
  serializeWorkbookForSave,
  validateLedgerInvariants
} from '@cavalry/finance-core';
import {
  prepareChatDeletions,
  prepareChatEntries
} from '../../src/renderer/features/assistant/cavalry-chat-entries.js';
import { encodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';
import { readChatTool } from '../../src/renderer/features/assistant/cavalry-chat-reads.js';

const today = '2026-12-20';
const purchase = {
  primaryAccount: 'Bank',
  template: 'expense_paid',
  category: 'General',
  amount: 100.25,
  date: '2026-12-08',
  description: 'Lunch'
};
const payment = {
  primaryAccount: 'Bank',
  secondaryAccount: 'Visa',
  template: 'debt_payment',
  amount: 90.25,
  date: '2026-12-18',
  description: 'Card repayment',
  category: 'Pay card'
};
const cardStatement = {
  account: 'Visa',
  openingBalance: 0,
  closingBalance: 10,
  closingDate: today,
  currency: 'PHP'
};

function setup() {
  let n = 0;
  const services = { createId: (prefix) => prefix + '-' + ++n };
  const workbook = createWorkbook({ now: today, currency: 'PHP' }, services);
  workbook.accounts.push(
    { id: 'bank', name: 'Bank', group: 'asset', currency: 'PHP' },
    { id: 'cc', name: 'Visa', group: 'liability', currency: 'PHP' },
    { id: 'usd', name: 'US Bank', group: 'asset', currency: 'USD' },
    { id: 'fees', name: 'Fee expense', group: 'expense', currency: 'PHP' }
  );
  workbook.categories.push(
    { id: 'debt', type: 'debt', name: 'Pay card' },
    { id: 'fees-category', type: 'expense', name: 'Fees', linkedAccountId: 'fees' }
  );
  workbook.counterparties = [{ id: 'store', name: 'Private Cafe' }];
  const stage = (entries, statement, base = workbook) =>
    prepareChatEntries(base, { entries, statement }, { today, services });
  return { workbook, stage };
}

function setupBill() {
  const { workbook, stage } = setup();
  const categoryId = workbook.categories.find((category) => category.name === 'General').id;
  workbook.recurringItems = [
    {
      id: 'bill',
      name: 'Monthly lunch',
      kind: 'subscription',
      accountId: 'bank',
      categoryId,
      amount: purchase.amount,
      currency: 'PHP',
      frequency: 'Monthly',
      anchorDate: purchase.date,
      isActive: true
    }
  ];
  const link = { recurringItemId: 'bill', recurringOccurrenceDate: purchase.date };
  const splitPurchase = {
    ...purchase,
    category: undefined,
    categorySplits: [
      { category: categoryId, amount: 70 },
      { category: 'Fees', amount: 30.25 }
    ]
  };
  return { workbook, stage, categoryId, link, splitPurchase };
}

function roundTrip(workbook) {
  const saved = serializeWorkbookForSave(workbook, { rejectInvalid: true });
  return deserializeWorkbookFromFile(saved.html, { rejectInvalid: true }).workbook;
}

function expectReversible(change) {
  expect(change.ok, JSON.stringify(change.error)).toBe(true);
  expect(validateLedgerInvariants(change.workbook).ok).toBe(true);
  const { revisions } = encodeChatChanges(change.changes);
  expect(revisions).toHaveLength(1);
  const restored = replayChatRevision(roundTrip(change.workbook), revisions[0], true);
  expect(restored.conflicts).toEqual([]);
  expect(restored.workbook.transactions).toEqual(change.changes[0].before.transactions);
  expect(restored.workbook.recurringReconciliations).toEqual(
    change.changes[0].before.recurringReconciliations
  );
}

describe('Cavalry chat entries', () => {
  it('finds and corrects the payee after reopening without losing or exposing the memo', () => {
    const { stage } = setup();
    const { workbook } = stage([
      {
        template: 'income_received',
        primaryAccount: 'Cash',
        category: 'Income',
        description: 'Christmas gift',
        amount: 150000,
        payee: 'Parents',
        note: 'Private memo'
      }
    ]);
    const reopened = deserializeWorkbookFromFile(
      serializeWorkbookForSave(workbook, { rejectInvalid: true }).html,
      { rejectInvalid: true }
    ).workbook;
    const find = (base, query) =>
      readChatTool(base, 'find_transactions', { query }, { today }).result;
    const first = find(reopened, 'pArEnTs');
    expect(first).toMatchObject({
      matched: 1,
      matched_transaction_totals: { income: 150000 },
      transactions: [{ description: 'Christmas gift', payee: 'Parents' }]
    });
    expect(JSON.stringify(first)).not.toContain('Private memo');
    expect(find(reopened, 'Private memo').matched).toBe(0);
    const update = (base, fields) =>
      stage(
        [{ operation: 'update_transaction', transactionId: first.transactions[0].id, ...fields }],
        undefined,
        base
      ).workbook;
    const renamed = update(reopened, { payee: 'Aunt' });
    expect(renamed.transactions[0].note).toContain('Private memo');
    expect(renamed.transactions[0].note).not.toContain('Parents');
    expect(find(renamed, 'parents').matched).toBe(0);
    expect(find(renamed, 'aunt').matched).toBe(1);
    const corrected = update(renamed, { note: 'Updated private memo' });
    expect(find(corrected, 'aunt').matched).toBe(1);
    expect(find(corrected, 'updated').matched).toBe(0);
    const known = update(corrected, { payee: 'store' });
    expect(known.transactions[0]).toMatchObject({
      counterpartyId: 'store',
      note: 'Updated private memo'
    });
    expect(find(known, 'aunt').matched).toBe(0);
    expect(find(known, 'Cafe').transactions[0].payee).toBe('Private Cafe');
  });

  it('asks about conflicting payees rather than silently collapsing separate purchases', () => {
    const { stage } = setup();
    const row = { ...purchase, payee: 'Marketplace' };
    const { workbook } = stage([row]);
    expect(
      stage([{ ...row, payee: 'MARKETPLACE' }], undefined, workbook).result.skipped
    ).toHaveLength(1);
    for (const payee of ['store', 'Different market']) {
      expect(stage([{ ...row, payee }], undefined, workbook)).toMatchObject({
        ok: false,
        error: { code: 'possible_duplicate', candidateIds: [workbook.transactions[0].id] }
      });
    }
    expect(stage([{ ...row, payee: 'Market\nShop' }])).toMatchObject({
      ok: false,
      error: { code: 'invalid_field' }
    });
  });

  it('removes only the requested postings with one reversible change per ID', () => {
    const { stage } = setup();
    const { workbook } = stage([
      { ...purchase, note: 'Private note', reference: 'Private reference' },
      { ...purchase, amount: 80 },
      payment
    ]);
    const [first, keep, last] = workbook.transactions;
    const original = structuredClone(workbook);
    const result = prepareChatDeletions(Object.freeze(workbook), {
      transactionIds: [first.id, last.id]
    });
    expect(result.ok).toBe(true);
    expect(workbook).toEqual(original);
    expect(result.workbook.transactions).toEqual([keep]);
    expect(result.workbook.transactions[0]).toBe(keep);
    expect(getAccountBalanceSnapshotAsOf(result.workbook, today).display.bank).toBe(-80);
    expect(result.changes.map((change) => change.transactionId)).toEqual([first.id, last.id]);
    expect(result.changes[0].before).toBe(workbook);
    expect(result.changes[0].after).toBe(result.changes[1].before);
    expect(result.changes[1].before.transactions).toEqual([keep, last]);
    expect(result.result.transactions).toMatchObject([
      { row: 1, operation: 'delete_transaction', transactionId: first.id, amount: 100.25 },
      { row: 2, operation: 'delete_transaction', transactionId: last.id, currency: 'PHP' }
    ]);
    expect(JSON.stringify(result.result)).not.toMatch(/Private|Lunch/);
  });

  it('refuses ambiguous, repeated and malformed deletion targets atomically', () => {
    const { stage } = setup();
    const { workbook } = stage([purchase, payment]);
    const [first, second] = workbook.transactions;
    const original = structuredClone(workbook);
    for (const args of [
      {},
      { transactionIds: [] },
      { transactionIds: first.id },
      { transactionIds: [first.id], query: 'Lunch' },
      { transactionIds: Array(101).fill(first.id) },
      ...['Lunch', first.id, ' ' + second.id, 'missing', '', null, 42].map((target) => ({
        transactionIds: [first.id, target]
      }))
    ]) {
      const result = prepareChatDeletions(workbook, args);
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty('workbook');
      expect(result).not.toHaveProperty('changes');
    }
    const args = { transactionIds: [first.id, second.id] };
    for (const [change, code] of [
      [{ categorySplits: [{ categoryId: 'dining' }] }, 'invalid_category_splits'],
      [{ lines: [...second.lines, second.lines[0]] }, 'transaction_unbalanced']
    ]) {
      const candidate = { ...workbook, transactions: [first, { ...second, ...change }] };
      expect(prepareChatDeletions(candidate, args)).toMatchObject({
        ok: false,
        error: { code }
      });
    }
    const duplicate = { ...workbook, transactions: [first, second, { ...second }] };
    expect(prepareChatDeletions(duplicate, args)).toMatchObject({
      ok: false,
      error: { code: 'invalid_target', row: 2 }
    });
    const damaged = { ...workbook, transactions: [first, { ...second, date: 'invalid' }] };
    expect(prepareChatDeletions(damaged, args)).toMatchObject({
      ok: false,
      error: { code: 'transaction_invalid_date' }
    });
    expect(workbook).toEqual(original);
  });

  it('creates, corrects, unsplits and deletes a linked purchase with one undo per action', () => {
    const { workbook, stage, categoryId, link, splitPurchase } = setupBill();
    const original = structuredClone(workbook);
    const created = stage([{ ...splitPurchase, ...link, note: 'Private memo', reference: 'Z1' }]);
    expectReversible(created);
    expect(workbook).toEqual(original);
    const [row] = created.workbook.transactions;
    const splits = [
      { categoryId, amount: 70 },
      { categoryId: 'fees-category', amount: 30.25 }
    ];
    expect(row).toMatchObject({
      ...link,
      categoryId,
      categorySplits: splits,
      lines: [
        { direction: 'debit', amount: 70 },
        { direction: 'debit', accountId: 'fees', amount: 30.25 },
        { direction: 'credit', accountId: 'bank', amount: 100.25 }
      ]
    });
    expect(created.result.transactions[0]).toMatchObject({
      ...link,
      categorySplits: splits,
      recurringReconciliations: [
        { occurrenceDate: purchase.date, decision: 'matched', allocatedBaseAmount: 100.25 }
      ]
    });
    expect(JSON.stringify(created.result)).not.toContain('Private memo');
    const update = (base, fields) =>
      stage(
        [
          {
            operation: 'update_transaction',
            transactionId: row.id,
            ...fields
          }
        ],
        undefined,
        Object.freeze(roundTrip(base))
      );
    const renamed = update(created.workbook, { date: '2026-12-09', description: 'Team lunch' });
    expectReversible(renamed);
    expect(renamed.workbook.transactions[0]).toMatchObject({
      ...link,
      date: '2026-12-09',
      description: 'Team lunch',
      categorySplits: splits,
      lines: row.lines
    });
    const changed = update(renamed.workbook, {
      amount: 120,
      categorySplits: [
        { category: 'Fees', amount: 20 },
        { category: 'General', amount: 100 }
      ]
    });
    expectReversible(changed);
    expect(changed.workbook.transactions[0]).toMatchObject({
      ...link,
      id: row.id,
      categoryId: 'fees-category',
      note: 'Private memo',
      reference: 'Z1',
      lines: [
        { accountId: 'fees', amount: 20 },
        { amount: 100 },
        { accountId: 'bank', amount: 120 }
      ]
    });
    expect(changed.workbook.recurringReconciliations).toMatchObject([
      { transactionId: row.id, decision: 'matched', method: 'explicit', allocatedBaseAmount: 120 }
    ]);
    expect(getAccountBalanceSnapshotAsOf(changed.workbook, today).display.bank).toBe(-120);
    const single = update(changed.workbook, { categorySplits: [], category: 'General' });
    expectReversible(single);
    expect(single.workbook.transactions[0]).not.toHaveProperty('categorySplits');
    expect(single.workbook.transactions[0].lines).toHaveLength(2);
    const split = update(single.workbook, {
      amount: purchase.amount,
      categorySplits: splitPurchase.categorySplits
    });
    expectReversible(split);
    expect(split.workbook.transactions[0]).toMatchObject({ ...link, categorySplits: splits });
    const removed = prepareChatDeletions(roundTrip(split.workbook), { transactionIds: [row.id] });
    expectReversible(removed);
    expect(removed.workbook.transactions).toEqual([]);
    expect(removed.workbook.recurringReconciliations).toEqual([]);
    expect(removed.workbook.recurringItems).toHaveLength(1);
    expect(removed.result.transactions[0].removedReconciliations).toBe(1);
  });

  it('applies manual matching rules for partial, invalidated and removed bill allocations', () => {
    const { stage, link } = setupBill();
    const before = stage([purchase]).workbook;
    const transactionId = before.transactions[0].id;
    const match = confirmRecurringReconciliationCommand(before, {
      transactionId,
      recurringItemId: link.recurringItemId,
      occurrenceDate: purchase.date,
      method: 'manual',
      allocatedBaseAmount: 40
    });
    expect(match.ok).toBe(true);
    const update = (fields) =>
      stage(
        [
          {
            operation: 'update_transaction',
            transactionId,
            ...fields
          }
        ],
        undefined,
        match.workbook
      );
    for (const [amount, allocation] of [
      [150, 40],
      [20, 20]
    ]) {
      const updated = update({ amount });
      expectReversible(updated);
      expect(updated.workbook.recurringReconciliations).toMatchObject([
        { transactionId, decision: 'matched', allocatedBaseAmount: allocation }
      ]);
    }
    const income = update({ template: 'income_received', category: 'Income' });
    expectReversible(income);
    expect(income.result.transactions[0].recurringReconciliations).toMatchObject([
      { decision: 'rejected', allocatedBaseAmount: 0 }
    ]);
    const removed = prepareChatDeletions(income.workbook, { transactionIds: [transactionId] });
    expectReversible(removed);
    expect(removed.workbook.recurringReconciliations).toEqual([]);
    expect(match.workbook.recurringReconciliations[0].allocatedBaseAmount).toBe(40);
  });

  it('does not add another full payment to a paid occurrence, even under another description', () => {
    const { stage, link, splitPurchase } = setupBill();
    const entry = { ...splitPurchase, ...link };
    const { workbook } = stage([entry]);
    expect(stage([entry], undefined, workbook).result.skipped).toHaveLength(1);
    const second = stage([{ ...entry, description: 'Another payment' }], undefined, workbook);
    expect(second).toMatchObject({ ok: false, error: { code: 'already_paid' } });
    expect(workbook.transactions).toHaveLength(1);
    expect(workbook.recurringReconciliations).toHaveLength(1);
  });

  it('blocks removals and replacements that would leave an orphaned sheet entry', () => {
    const { stage } = setup();
    const { workbook } = stage([purchase, payment]);
    const [keep, referenced] = workbook.transactions;
    workbook.sheets = [{ id: 'dec', entries: [{ id: 'entry', transactionId: referenced.id }] }];
    const original = structuredClone(workbook);
    expect(
      prepareChatDeletions(workbook, { transactionIds: [keep.id, referenced.id] })
    ).toMatchObject({
      ok: false,
      error: { code: 'transaction_dependency' }
    });
    expect(
      prepareChatEntries(workbook, {
        replaceTransactionId: referenced.id,
        entries: [{ ...payment, amount: 70 }]
      })
    ).toMatchObject({ ok: false, error: { code: 'transaction_dependency' } });
    expect(workbook).toEqual(original);
  });

  it('keeps an entire batch unchanged for invalid links, split totals and ambiguous corrections', () => {
    const { workbook, stage, link, splitPurchase } = setupBill();
    const part = { category: 'Fees', amount: 1 };
    const remainder = { category: 'General', amount: 99.25 };
    const original = structuredClone(workbook);
    for (const invalid of [
      { category: 'General' },
      { amount: 80 },
      { categorySplits: {} },
      { categorySplits: [part] },
      { categorySplits: [part, { ...part, amount: 99.25 }] },
      {
        categorySplits: [
          { ...part, amount: 0 },
          { ...remainder, amount: purchase.amount }
        ]
      },
      { categorySplits: [part, { ...remainder, extra: 'value' }] },
      { categorySplits: [part, { ...remainder, category: 'Income' }] },
      { template: 'merchant_refund' },
      { recurringItemId: 'bill' },
      { ...link, recurringItemId: 'missing' },
      { ...link, recurringOccurrenceDate: today }
    ]) {
      const failed = stage([payment, { ...splitPurchase, ...invalid }]);
      expect(failed, JSON.stringify(invalid)).toMatchObject({ ok: false, error: { row: 2 } });
      expect(failed).not.toHaveProperty('changes');
      expect(failed).not.toHaveProperty('workbook');
    }
    expect(workbook).toEqual(original);
    const { workbook: before } = stage([{ ...splitPurchase, ...link }]);
    for (const invalid of [
      { amount: 80 },
      { category: 'Fees' },
      { categorySplits: [] },
      { ...link, recurringItemId: 'other', note: 'new' }
    ]) {
      const edit = {
        operation: 'update_transaction',
        transactionId: before.transactions[0].id,
        ...invalid
      };
      expect(stage([edit], undefined, before)).toMatchObject({ ok: false, error: { row: 1 } });
    }
    expect(
      stage([{ ...splitPurchase, categorySplits: [part, remainder] }], undefined, before)
    ).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate' }
    });
  });

  it('replaces one posting with multiple independent transactions in a single undo step', () => {
    const { stage } = setup();
    const { workbook } = stage([purchase, payment]);
    const [original, keep] = workbook.transactions;
    const before = structuredClone(workbook);
    const args = {
      replaceTransactionId: original.id,
      entries: [
        { ...purchase, amount: 70, payee: 'Cafe', note: 'Private memo' },
        { ...purchase, amount: 30.25, category: 'Fees', description: 'Fee' }
      ]
    };
    const replaced = prepareChatEntries(Object.freeze(workbook), args, { today });
    expectReversible(replaced);
    expect(workbook).toEqual(before);
    expect(replaced.result.replacedTransactionId).toBe(original.id);
    expect(JSON.stringify(replaced.result)).not.toContain('Private memo');
    expect(replaced.workbook.transactions).toHaveLength(3);
    const [retained, first, second] = replaced.workbook.transactions;
    expect(retained).toBe(keep);
    expect(first.reference).toMatch(/^advisor:companion:/);
    expect(second.reference).toBe(first.reference);
    expect(first.id).not.toBe(second.id);
    expect(first.id).not.toBe(original.id);
    expect(first.amount + second.amount).toBe(purchase.amount);
    const edited = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: second.id,
          amount: 40
        }
      ],
      undefined,
      replaced.workbook
    );
    expectReversible(edited);
    expect(edited.workbook.transactions[2].amount).toBe(40);
    expect(edited.workbook.transactions[1]).toEqual(first);
  });

  it('never removes a replacement target if any input is invalid, duplicate or linked', () => {
    const { stage, link } = setupBill();
    const { workbook } = stage([purchase, payment]);
    const before = structuredClone(workbook);
    const replaceTransactionId = workbook.transactions[0].id;
    const good = { ...purchase, amount: 70 };
    for (const invalid of [
      { replaceTransactionId: 'missing', entries: [good] },
      { statement: cardStatement, entries: [good] },
      { entries: [good, payment] },
      { entries: [good, good] },
      { entries: [good, { ...purchase, category: 'Income' }] },
      { entries: [good, { ...purchase, source: 'statement' }] },
      { entries: [good, { ...purchase, reference: 'A1' }] },
      {
        entries: [
          good,
          {
            operation: 'update_transaction',
            transactionId: workbook.transactions[1].id,
            amount: 22
          }
        ]
      }
    ]) {
      const result = prepareChatEntries(workbook, { replaceTransactionId, ...invalid }, { today });
      expect(result, JSON.stringify(invalid)).toMatchObject({ ok: false });
      expect(result).not.toHaveProperty('changes');
      expect(result).not.toHaveProperty('workbook');
    }
    expect(workbook).toEqual(before);
    const linked = stage([{ ...purchase, ...link }]).workbook;
    expect(
      prepareChatEntries(linked, {
        replaceTransactionId: linked.transactions[0].id,
        entries: [good]
      })
    ).toMatchObject({
      ok: false,
      error: { code: 'transaction.recurring_replacement_unsupported' }
    });
    const income = stage([
      { ...purchase, template: 'income_received', category: 'Income' }
    ]).workbook;
    income.transactions[0].eventKind = 'reimbursement';
    expect(
      prepareChatEntries(income, {
        replaceTransactionId: income.transactions[0].id,
        entries: [good]
      })
    ).toMatchObject({
      ok: false,
      error: { code: 'transaction.reimbursement_replacement_unsupported' }
    });
  });

  it('uses stable row numbers when two equal replacements need duplicate approval', () => {
    const { stage } = setup();
    const { workbook } = stage([{ ...purchase, amount: 100 }]);
    const original = structuredClone(workbook);
    const half = { ...purchase, amount: 50 };
    const replace = (approval) =>
      prepareChatEntries(
        workbook,
        {
          replaceTransactionId: workbook.transactions[0].id,
          entries: [half, { ...half, ...approval }]
        },
        { today }
      );
    const blocked = replace({});
    expect(blocked).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', row: 2, candidateRows: [1] }
    });
    expect(blocked.error).not.toHaveProperty('candidateIds');
    for (const invalid of [
      { confirmedDuplicateId: workbook.transactions[0].id },
      { confirmedDuplicateRows: '1' },
      { confirmedDuplicateRows: [] },
      { confirmedDuplicateRows: ['1'] },
      { confirmedDuplicateRows: [1, 1] },
      { confirmedDuplicateRows: [2] },
      { confirmedDuplicateRows: [1], confirmedDuplicateIds: [] }
    ]) {
      expect(replace(invalid)).toMatchObject({
        ok: false,
        error: { code: 'invalid_duplicate_confirmation', row: 2 }
      });
    }
    const confirmed = replace({ confirmedDuplicateRows: [1] });
    expectReversible(confirmed);
    expect(confirmed.workbook.transactions.map((row) => row.amount)).toEqual([50, 50]);
    expect(new Set(confirmed.workbook.transactions.map((row) => row.id)).size).toBe(2);
    expect(workbook).toEqual(original);
  });

  it('round-trips the demo receipt and statement with exactly one coffee and reversible changes', () => {
    const source = readFileSync(
      new URL('../../../../examples/workbooks/chat-demo.html', import.meta.url),
      'utf8'
    );
    const load = (html) => deserializeWorkbookFromFile(html, { rejectInvalid: true }).workbook;
    const save = (workbook) => serializeWorkbookForSave(workbook, { rejectInvalid: true }).html;
    const demo = load(source);
    const { stage } = setup();
    expect(demo.transactions).toHaveLength(36);
    expect(demo.transactions.every((row) => row.date < '2026-12-01')).toBe(true);
    expect(getAccountBalanceSnapshotAsOf(demo, today).display).toMatchObject({
      demo_gcash: 10000,
      demo_checking: 92435,
      demo_card: 0,
      demo_cash: 8400
    });
    const coffee = {
      template: 'expense_paid',
      primaryAccount: 'GCash',
      amount: 180,
      date: '2026-12-03',
      description: 'Demo Coffee',
      payee: 'Demo Coffee',
      reference: 'DEMO-COFFEE-01',
      category: 'Dining'
    };
    const receipt = stage([{ ...coffee, source: 'receipt' }], undefined, demo);
    const reopened = load(save(receipt.workbook));
    expect(getAccountBalanceSnapshotAsOf(reopened, today).display.demo_gcash).toBe(9820);
    const statement = {
      account: 'demo_gcash',
      currency: 'PHP',
      openingBalance: 10000,
      closingBalance: 11700,
      closingDate: '2026-12-07'
    };
    const rows = [
      coffee,
      {
        ...coffee,
        date: '2026-12-05',
        description: 'Demo Market',
        payee: 'Demo Market',
        amount: 620,
        category: 'Groceries',
        reference: 'DEMO-MARKET-01'
      },
      {
        ...coffee,
        date: '2026-12-07',
        description: 'Demo Freelance',
        payee: 'Demo Freelance',
        amount: 2500,
        category: 'Freelance',
        template: 'income_received',
        reference: 'DEMO-WORK-01'
      }
    ];
    const batch = stage(rows, statement, reopened);
    expect(batch.result.statement).toMatchObject({
      rowCount: 3,
      movement: 1700,
      ledgerCheck: { matches: true, ledgerBalance: 11700 }
    });
    expect(batch.result.skipped).toEqual([
      { row: 1, reason: 'duplicate', transactionId: receipt.changes[0].transactionId }
    ]);
    const final = load(save(batch.workbook));
    expect(final.transactions).toHaveLength(39);
    expect(stage(rows, statement, final).changes).toHaveLength(0);
    const undo = (workbook, changes) =>
      encodeChatChanges(changes)
        .revisions.reverse()
        .reduce((current, revision) => {
          const replay = replayChatRevision(current, revision, true);
          expect(replay.conflicts).toEqual([]);
          return replay.workbook;
        }, workbook);
    expect(undo(final, batch.changes)).toEqual(reopened);
    expect(undo(reopened, receipt.changes)).toEqual(demo);
  });

  it('allows distinct same-price purchases and masks account numbers on the receipt', () => {
    const { workbook, stage } = setup();
    workbook.accounts.find((item) => item.id === 'bank').name = 'Checking 1234 5678 1234';
    const a = { ...purchase, source: 'statement', primaryAccount: 'bank', reference: 'a' };
    const b = { ...a, description: 'Books', reference: 'b' };
    const result = stage([a, b]);
    expect(result.changes).toHaveLength(2);
    expect(result.result.transactions[0].primaryAccount).toBe('Checking ••••');
    expect(stage([a, { ...a, reference: 'b' }])).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate' }
    });
  });
  it('stages balanced card purchases and repayments and checks positive liability balances', () => {
    const { workbook, stage } = setup();
    const original = structuredClone(workbook);
    Object.freeze(workbook);
    Object.freeze(workbook.transactions);
    const charge = {
      ...purchase,
      primaryAccount: 'cc',
      reference: 'R92',
      note: 'secret note',
      payee: 'private cafe'
    };
    const result = stage([charge, payment], cardStatement);
    expect(result).toMatchObject({
      ok: true,
      result: {
        statement: {
          accountId: 'cc',
          movement: 10,
          closingBalance: 10,
          rowCount: 2,
          ledgerCheck: { matches: true, ledgerBalance: 10, difference: 0 }
        },
        transactions: [
          {
            template: 'expense_charged',
            payee: 'Private Cafe',
            category: 'General',
            primaryAccount: 'Visa'
          },
          { template: 'debt_payment', primaryAccount: 'Bank', secondaryAccount: 'Visa' }
        ]
      }
    });
    expect(workbook).toEqual(original);
    const [first, second] = result.changes;
    expect(first.before).toBe(workbook);
    expect(first.after).toBe(second.before);
    expect(second.after).toBe(result.workbook);
    expect(first.after.transactions).toHaveLength(1);
    expect(first.after.transactions[0]).toBe(second.after.transactions[0]);
    expect(first.after.accounts).toBe(workbook.accounts);
    const { revisions } = encodeChatChanges(result.changes);
    const undo = replayChatRevision(second.after, revisions[1], true);
    expect(undo).toEqual({ workbook: first.after, conflicts: [] });
    expect(replayChatRevision(undo.workbook, revisions[0], true)).toEqual({
      workbook,
      conflicts: []
    });
    expect(first.transactionId).toMatch(/^txn_/);
    expect(first.after.transactions[0]).toMatchObject({
      counterpartyId: 'store',
      reference: 'R92',
      note: 'secret note',
      source: 'chat_statement'
    });
    expect(JSON.stringify(result.result)).not.toMatch(/secret note|Lunch|R92/i);
    const staged = result.workbook;
    expect(validateLedgerInvariants(staged).ok).toBe(true);
    expect(buildMonthlyCashFlowReport(staged).summary).toMatchObject({
      expense: 100.25,
      debt: 90.25,
      outflow: 90.25,
      net: -90.25
    });
    const lineIds = staged.transactions.flatMap((row) => row.lines.map((line) => line.id));
    expect(new Set(lineIds).size).toBe(4);
  });

  it('includes existing receipt matches once in statement math and applies no repeated entries', () => {
    const { stage } = setup();
    const receipt = { ...purchase, source: 'receipt', payee: 'Vendor', reference: 'R-1' };
    const { workbook } = stage([receipt]);
    expect(workbook.transactions[0].note).toBe('Payee: Vendor');
    const rows = [
      { ...purchase, description: 'Bank posted name', reference: 'R-1' },
      { ...purchase, description: '  LUNCH ' },
      {
        primaryAccount: 'bank',
        template: 'income_received',
        amount: 200,
        description: 'Wages',
        category: 'Income',
        date: today
      }
    ];
    const statement = {
      account: 'bank',
      openingBalance: 150,
      closingBalance: 249.75,
      currency: 'PHP',
      closingDate: today
    };
    const result = stage(rows, statement, workbook);
    expect(result.ok).toBe(true);
    expect(result.result.skipped).toHaveLength(2);
    expect(result.changes).toHaveLength(1);
    expect(result.result.statement).toMatchObject({
      matches: true,
      rowCount: 2,
      movement: 99.75,
      ledgerCheck: { matches: false, difference: 150 }
    });
    const again = stage(rows, statement, result.workbook);
    expect(again.changes).toEqual([]);
    expect(again.result.skipped).toHaveLength(3);
    expect(again.workbook).toBe(result.workbook);
  });

  it('separates staged internal transfers, merchant refunds, and charges', () => {
    const { stage } = setup();
    const transfer = {
      template: 'transfer',
      primaryAccount: 'Bank',
      secondaryAccount: 'Cash',
      amount: 100,
      description: 'ATM withdrawal',
      date: today
    };
    const refund = { ...purchase, template: 'merchant_refund' };
    const result = stage([purchase, purchase, transfer, refund], {
      account: 'Bank',
      openingBalance: 1000,
      closingBalance: 900,
      currency: 'PHP'
    });
    expect(result.result).toMatchObject({
      statement: { movement: -100, rowCount: 3 },
      skipped: [{ row: 2 }]
    });
    expect(getAccountBalanceSnapshotAsOf(result.workbook, today).display.bank).toBe(-100);
    expect(buildMonthlyCashFlowReport(result.workbook).summary).toMatchObject({
      expense: 0,
      income: 0,
      transferCount: 1,
      net: 0
    });
  });

  it('rejects ambiguous receipt and statement overlaps or reused references before any post', () => {
    const { stage } = setup();
    const receipt = { ...purchase, source: 'receipt', reference: 'a' };
    expect(
      stage([receipt, { ...purchase, source: 'statement', date: '2026-12-10' }])
    ).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', row: 2 }
    });
    expect(
      stage([receipt, { ...purchase, source: 'statement', description: 'BANK*STORE 200' }])
    ).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', row: 2 }
    });
    expect(stage([receipt, { ...receipt, amount: 110 }])).toMatchObject({
      ok: false,
      error: { code: 'reference_conflict', row: 2 }
    });
  });

  it('preserves stable identity, source and untouched fields while rebuilding category and amount postings', () => {
    const { stage } = setup();
    const before = stage([
      { ...purchase, source: 'receipt', note: 'private', payee: 'store', reference: 'A4' }
    ]).workbook;
    before.transactions[0].private = true;
    const original = structuredClone(before);
    const id = before.transactions[0].id;
    const edit = {
      operation: 'update_transaction',
      transactionId: id,
      category: 'Fees',
      amount: 120
    };
    const update = stage([edit], undefined, before);
    expect(before).toEqual(original);
    expect(update.changes[0].before).toEqual(original);
    expect(update.changes[0].transactionId).toBe(id);
    expect(update.changes[0].after.transactions[0]).toMatchObject({
      private: true,
      id,
      description: 'Lunch',
      date: '2026-12-08',
      reference: 'A4',
      source: 'chat_receipt',
      note: 'private',
      counterpartyId: 'store',
      amount: 120,
      baseAmount: 120,
      categoryId: 'fees-category',
      lines: [
        { accountId: 'fees', direction: 'debit', amount: 120 },
        { accountId: 'bank', direction: 'credit', amount: 120 }
      ]
    });
    expect(update.workbook.transactions).toHaveLength(1);
    expect(stage([edit, edit], undefined, before)).toMatchObject({
      ok: false,
      error: { code: 'invalid_target', row: 2 }
    });
    expect(stage([{ ...edit, transactionId: 'missing' }], undefined, before)).toMatchObject({
      ok: false,
      error: { code: 'invalid_target' }
    });
  });

  it('keeps original postings when editing a note, and supports a documented FX rate', () => {
    const { stage } = setup();
    const result = stage([
      { ...purchase, primaryAccount: 'US Bank', amount: 10, fxRateToBase: 59.25 }
    ]);
    expect(result.workbook.transactions[0]).toMatchObject({
      originalCurrency: 'USD',
      amount: 10,
      baseAmount: 592.5
    });
    const txn = result.workbook.transactions[0];
    const updated = stage(
      [{ operation: 'update_transaction', transactionId: txn.id, note: 'work lunch' }],
      undefined,
      result.workbook
    );
    expect(updated.workbook.transactions[0].lines).toEqual(txn.lines);
    expect(stage([{ ...purchase, currency: 'USD', fxRateToBase: 59 }])).toMatchObject({
      ok: false,
      error: { code: 'account_currency_conversion_confirmation_required' }
    });
    expect(
      stage([{ ...purchase, source: 'manual', date: undefined }]).result.transactions[0].date
    ).toBe(today);
  });

  it('records both opening balance directions, card transfers and liability payments', () => {
    const { stage } = setup();
    const opening = {
      ...purchase,
      template: 'opening_balance',
      category: undefined,
      description: 'Initial balance'
    };
    const transfer = { ...payment, template: 'transfer', category: undefined, amount: 5 };
    const batch = stage([
      opening,
      { ...opening, primaryAccount: 'Visa' },
      transfer,
      { ...payment, template: 'liability_payment' }
    ]);
    expect(batch.ok, JSON.stringify(batch.error)).toBe(true);
    expect(getAccountBalanceSnapshotAsOf(batch.workbook, today).display).toMatchObject({
      cc: 5,
      bank: 5
    });
    expect(batch.workbook.transactions.map((item) => item.template)).toEqual([
      'opening_balance',
      'opening_balance',
      'transfer',
      'liability_payment'
    ]);
    const edited = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: batch.workbook.transactions[1].id,
          amount: 125
        }
      ],
      undefined,
      batch.workbook
    );
    expectReversible(edited);
    expect(getAccountBalanceSnapshotAsOf(edited.workbook, today).display.cc).toBe(29.75);
    expect(stage([opening, payment], undefined, batch.workbook).result.skipped).toHaveLength(2);
  });

  it('moves a split from Unassigned Cash to a card and back without losing archived allocations', () => {
    const { stage, workbook, splitPurchase } = setupBill();
    workbook.accounts.push({
      id: 'unassigned',
      name: 'Unassigned Cash',
      currency: 'PHP',
      group: 'asset',
      isSystem: true
    });
    const { workbook: posted } = stage([{ ...splitPurchase, primaryAccount: 'Unassigned Cash' }]);
    const [purchaseRow] = posted.transactions;
    const edit = { operation: 'update_transaction', transactionId: purchaseRow.id };
    posted.categories.find((item) => item.id === 'fees-category').isActive = false;
    const card = stage([{ ...edit, primaryAccount: 'Visa' }], undefined, posted);
    expectReversible(card);
    expect(card.workbook.transactions[0]).toMatchObject({
      template: 'expense_charged',
      categorySplits: purchaseRow.categorySplits
    });
    expect(getAccountBalanceSnapshotAsOf(card.workbook, today).display).toMatchObject({
      unassigned: 0,
      cc: 100.25
    });
    const cash = stage([{ ...edit, primaryAccount: 'Bank' }], undefined, card.workbook);
    expectReversible(cash);
    expect(cash.workbook.transactions[0]).toMatchObject({
      template: 'expense_paid',
      categorySplits: purchaseRow.categorySplits
    });
    expect(getAccountBalanceSnapshotAsOf(cash.workbook, today).display).toMatchObject({
      bank: -100.25,
      cc: 0
    });
  });

  it('preserves metadata on reimbursements, archived assignments and legacy journals', () => {
    const { stage } = setup();
    const income = { ...purchase, template: 'income_received', category: 'Income', payee: 'store' };
    const before = stage([income]).workbook;
    const row = before.transactions[0];
    row.eventKind = 'reimbursement';
    row.note = '  formatted memo  ';
    row.private = true;
    before.accounts.find((account) => account.id === 'bank').isActive = false;
    before.categories.find((category) => category.id === row.categoryId).isActive = false;
    const edit = { operation: 'update_transaction', transactionId: row.id };
    const corrected = stage([{ ...edit, amount: 200 }], undefined, before);
    expect(corrected.workbook.transactions[0]).toMatchObject({
      note: row.note,
      private: true,
      eventKind: 'reimbursement',
      counterpartyId: 'store',
      amount: 200
    });
    const cleared = stage([{ ...edit, payee: '' }], undefined, corrected.workbook);
    expect(cleared.workbook.transactions[0].counterpartyId).toBe('');
    const legacy = structuredClone(before);
    const journal = legacy.transactions[0];
    journal.template = 'manual_journal';
    journal.eventKind = 'adjustment';
    const updated = stage(
      [{ ...edit, description: 'Journal correction', date: today }],
      undefined,
      legacy
    );
    expect(updated.workbook.transactions[0]).toMatchObject({
      ...journal,
      date: today,
      description: 'Journal correction'
    });
    expect(stage([{ ...edit, amount: 333 }], undefined, legacy)).toMatchObject({
      ok: false,
      error: { code: 'template_required' }
    });
    expect(prepareChatDeletions(legacy, { transactionIds: [journal.id] }).ok).toBe(true);
  });

  it('preserves rounded FX split postings and allows confirmed conversions only with a rate', () => {
    const { stage, splitPurchase } = setupBill();
    const entered = { ...splitPurchase, currency: 'USD', fxRateToBase: 59.25 };
    expect(stage([entered])).toMatchObject({
      ok: false,
      error: { code: 'account_currency_conversion_confirmation_required' }
    });
    const saved = stage([{ ...entered, allowCurrencyConversion: true }]);
    expectReversible(saved);
    const [row] = saved.workbook.transactions;
    expect(row).toMatchObject({
      amount: 100.25,
      originalCurrency: 'USD',
      fxRateToBase: 59.25,
      baseAmount: 5939.81,
      lines: [
        { amount: 70, currency: 'USD', baseAmount: 4147.5 },
        { amount: 30.25, currency: 'USD', baseAmount: 1792.31 },
        { amount: 5939.81, currency: 'PHP', baseAmount: 5939.81 }
      ]
    });
    const corrected = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: row.id,
          note: 'Team lunch'
        }
      ],
      undefined,
      saved.workbook
    );
    expectReversible(corrected);
    expect(corrected.workbook.transactions[0].lines).toEqual(row.lines);
    const moved = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: row.id,
          primaryAccount: 'US Bank'
        }
      ],
      undefined,
      corrected.workbook
    );
    expectReversible(moved);
    expect(moved.workbook.transactions[0].lines.at(-1)).toMatchObject({
      amount: 100.25,
      currency: 'USD',
      accountId: 'usd',
      baseAmount: 5939.81
    });
  });

  it('uses the native default description for manual posts, explicit resets and duplicate checks', () => {
    const { stage } = setup();
    const rows = [
      {
        ...purchase,
        description: undefined,
        template: 'transfer',
        secondaryAccount: 'Cash',
        category: undefined
      },
      { ...purchase, description: '', template: 'merchant_refund' },
      { ...purchase, description: undefined, payee: 'store' },
      { ...purchase, description: undefined, template: 'income_received', category: 'Income' }
    ];
    const created = stage(rows);
    const descriptions = [
      'Transfer: Bank → Cash',
      'General refund',
      'General paid to Private Cafe',
      'Income received'
    ];
    expect(created.workbook.transactions.map((row) => row.description)).toEqual(descriptions);
    expect(stage(rows, undefined, roundTrip(created.workbook)).result.skipped).toHaveLength(4);
    const before = stage([purchase]).workbook;
    const reset = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: before.transactions[0].id,
          description: ''
        }
      ],
      undefined,
      before
    );
    expectReversible(reset);
    expect(reset.workbook.transactions[0].description).toBe('General paid');
    for (const source of ['receipt', 'statement']) {
      for (const description of [undefined, '']) {
        expect(stage([{ ...purchase, source, description }])).toMatchObject({
          ok: false,
          error: { code: 'invalid_field', field: 'description' }
        });
      }
    }
  });

  it.each(['expense_paid', 'merchant_refund'])(
    'asks about conflicting single categories on %s',
    (template) => {
      const { stage } = setup();
      const row = { ...purchase, template };
      const { workbook } = stage([row]);
      const id = workbook.transactions[0].id;
      const other = { ...row, category: 'Fees' };
      expect(stage([other], undefined, workbook)).toMatchObject({
        ok: false,
        error: { code: 'possible_duplicate', candidateIds: [id] }
      });
      expect(stage([row, other])).toMatchObject({
        ok: false,
        error: { code: 'possible_duplicate', row: 2, candidateRows: [1] }
      });
      const recorded = stage([{ ...other, confirmedDuplicateId: id }], undefined, workbook);
      expectReversible(recorded);
      expect(recorded.workbook.transactions[1].categoryId).toBe('fees-category');
      expect(
        stage([
          { ...row, reference: 'same' },
          { ...other, reference: 'same', confirmedDuplicateRows: [1] }
        ])
      ).toMatchObject({
        ok: false,
        error: { code: 'reference_conflict' }
      });
    }
  );

  it('requires every matching transaction ID when confirming another identical purchase', () => {
    const { stage } = setup();
    const { workbook } = stage([purchase, { ...purchase, confirmedDuplicateRows: [1] }]);
    const ids = workbook.transactions.map((row) => row.id);
    const retry = (fields) => stage([{ ...purchase, ...fields }], undefined, workbook);
    expect(retry({})).toMatchObject({
      ok: false,
      error: { code: 'possible_duplicate', candidateIds: ids }
    });
    for (const fields of [
      { confirmedDuplicateId: ids[0] },
      { confirmedDuplicateIds: [ids[0]] },
      { confirmedDuplicateIds: [ids[0], ids[0]] },
      { confirmedDuplicateIds: [ids[0], 'stale'] },
      { confirmedDuplicateIds: [...ids, 'extra'] },
      { confirmedDuplicateIds: ids, confirmedDuplicateId: ids[0] },
      { confirmedDuplicateIds: ids, confirmedDuplicateRows: [1] }
    ])
      expect(retry(fields)).toMatchObject({
        ok: false,
        error: { code: 'invalid_duplicate_confirmation' }
      });
    const third = retry({ confirmedDuplicateIds: [ids[1], ids[0]] });
    expectReversible(third);
    expect(third.workbook.transactions).toHaveLength(3);
    expect(workbook.transactions).toHaveLength(2);
    expect(
      stage([{ ...purchase, confirmedDuplicateIds: ids }], undefined, third.workbook)
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_duplicate_confirmation' }
    });
  });

  it('requires both prior row numbers and saved IDs for a mixed batch of identical payments', () => {
    const { stage } = setup();
    const { workbook } = stage([payment]);
    const id = workbook.transactions[0].id;
    const second = { ...payment, confirmedDuplicateId: id };
    const batch = (fields) => stage([second, { ...payment, ...fields }], undefined, workbook);
    for (const incomplete of [{ confirmedDuplicateId: id }, { confirmedDuplicateRows: [1] }]) {
      const blocked = batch(incomplete);
      expect(blocked).toMatchObject({
        ok: false,
        error: {
          code: 'invalid_duplicate_confirmation',
          row: 2,
          candidateIds: [id],
          candidateRows: [1]
        }
      });
      expect(blocked).not.toHaveProperty('workbook');
    }
    const posted = batch({ confirmedDuplicateId: id, confirmedDuplicateRows: [1] });
    expect(posted.workbook.transactions).toHaveLength(3);
    expect(posted.changes).toHaveLength(2);
    expect(posted.result.skipped).toEqual([]);
  });

  it('requires the actual duplicate ID, then allows independent corrections by ID', () => {
    const { stage } = setup();
    const { workbook } = stage([purchase]);
    const [row] = workbook.transactions;
    expect(
      stage([{ ...purchase, confirmedDuplicateId: 'other' }], undefined, workbook)
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_duplicate_confirmation' }
    });
    const distinct = stage([{ ...purchase, confirmedDuplicateId: row.id }], undefined, workbook);
    expectReversible(distinct);
    const second = distinct.workbook.transactions[1];
    const changed = stage(
      [
        {
          operation: 'update_transaction',
          transactionId: second.id,
          category: 'Fees',
          note: 'Separate purchase'
        }
      ],
      undefined,
      distinct.workbook
    );
    expectReversible(changed);
    expect(changed.workbook.transactions).toMatchObject([
      row,
      { id: second.id, categoryId: 'fees-category', note: 'Separate purchase' }
    ]);
    const referenced = stage([{ ...purchase, reference: 'Z1' }]).workbook;
    expect(
      stage(
        [
          {
            ...purchase,
            reference: 'Z1',
            confirmedDuplicateId: referenced.transactions[0].id
          }
        ],
        undefined,
        referenced
      )
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid_duplicate_confirmation' }
    });
  });

  it('fails an entire batch when a row or statement check fails', () => {
    const { stage, workbook } = setup();
    const original = structuredClone(workbook);
    for (const invalid of [
      { amount: 0 },
      { amount: -1 },
      { amount: 1.555 },
      { amount: NaN },
      { amount: '20' },
      { date: '2026-02-29' },
      { date: undefined, source: 'receipt' },
      { date: undefined, source: 'statement' },
      { primaryAccount: undefined },
      { category: 'Missing' },
      { category: 'Income' },
      { primaryAccount: 'fees' },
      { primaryAccount: 'Missing Bank' },
      { category: undefined },
      { allowDuplicate: true },
      { confirmed: true },
      { allowCurrencyConversion: true },
      { template: 'unknown' },
      { operation: 'delete_transaction' },
      { template: 'debt_payment' },
      { template: 'transfer', secondaryAccount: 'Visa' },
      { template: 'transfer', secondaryAccount: 'Bank' },
      { currency: 'Pesos' },
      { fxRateToBase: -1 }
    ]) {
      const failed = stage([payment, { ...purchase, ...invalid }]);
      expect(failed, JSON.stringify(invalid)).toMatchObject({ ok: false, error: { row: 2 } });
      expect(failed.workbook).toBeUndefined();
    }
    for (const invalid of [
      { closingBalance: 1 },
      { openingBalance: 4 },
      { account: 'Cash' },
      { currency: 'USD' },
      { closingDate: '2026-10-01' },
      { closingDate: 'unknown' },
      { closingBalance: '10' }
    ]) {
      const failed = stage([{ ...purchase, primaryAccount: 'cc' }, payment], {
        ...cardStatement,
        ...invalid
      });
      expect(failed).toMatchObject({ ok: false });
      expect(failed.workbook).toBeUndefined();
    }
    expect(workbook).toEqual(original);
  });

  it('rejects ambiguous and archived account, category and payee names', () => {
    const { workbook, stage } = setup();
    workbook.accounts.push({ id: 'b2', name: 'Bank', group: 'asset', currency: 'PHP' });
    expect(stage([purchase])).toMatchObject({
      ok: false,
      error: { code: 'ambiguous_reference', field: 'primaryAccount' }
    });
    const explicit = { ...purchase, primaryAccount: 'bank' };
    expect(stage([explicit]).ok).toBe(true);
    workbook.counterparties.push({ id: 'other-store', name: 'Private Cafe' });
    expect(stage([{ ...explicit, payee: 'Private Cafe' }])).toMatchObject({
      ok: false,
      error: { code: 'ambiguous_reference', field: 'payee' }
    });
    workbook.categories.push({ id: 'second', name: 'General', type: 'expense' });
    expect(stage([explicit])).toMatchObject({
      ok: false,
      error: { code: 'ambiguous_reference', field: 'category' }
    });
    workbook.accounts.find((a) => a.id === 'bank').isActive = false;
    expect(stage([explicit])).toMatchObject({
      ok: false,
      error: { code: 'reference_not_found', field: 'primaryAccount' }
    });
  });
});
