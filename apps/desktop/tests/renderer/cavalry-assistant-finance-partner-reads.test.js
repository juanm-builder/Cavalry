import { buildTransactionTableView } from '@cavalry/finance-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { executeCavalryAssistantTool } from '../../src/renderer/features/assistant/cavalry-assistant-tools.js';

const workbook = () => ({
  id: 'main',
  year: 2026,
  currency: 'PHP',
  accounts: [{ id: 'wallet', name: 'Wallet', group: 'asset', currency: 'PHP' }],
  categories: [{ id: 'food', name: 'Food', type: 'expense' }],
  sheets: [],
  settings: { usdToBaseRate: 60, providerSecret: 'private-token' },
  recurringItems: [
    {
      id: 'rent',
      name: 'Rent',
      categoryId: 'food',
      frequency: 'Monthly',
      dueDate: '2026-10-05',
      amount: 20,
      currency: 'USD',
      monthOverrides: { '2026-12': { amount: 23 } }
    }
  ],
  transactions: []
});

const call = (book, name, args, today = '2026-12-01') =>
  executeCavalryAssistantTool(
    { name, arguments: args, call_id: 'test' },
    { getWorkbook: () => book, services: { defaultDate: today } }
  );

function posting(id, date, amount, eventKind = 'purchase', fields = {}) {
  return { id, date, amount, currency: 'PHP', categoryId: 'food', eventKind, lines: [], ...fields };
}

afterEach(() => vi.unstubAllGlobals());

describe('finance partner workbook reads', () => {
  it('uses every prior posting across accounts and separates target actuals, refunds and expected charges', async () => {
    const book = workbook();
    book.accounts.push({ id: 'old-card', name: 'Old card', group: 'liability', isActive: false });
    book.transactions = Array.from({ length: 520 }, (_, index) =>
      posting('small-' + index, '2026-10-02', 1, 'purchase', {
        lines: [{ accountId: 'old-card', direction: 'credit', amount: 1 }]
      })
    );
    book.transactions.push(
      posting('refund', '2026-10-05', 20, 'merchant_refund'),
      posting('usd', '2026-11-01', 5, 'purchase', { currency: 'USD', fxRateToBase: 55 }),
      posting('salary', '2026-11-10', 10000, 'income_received', { categoryId: '' }),
      posting('transfer', '2026-11-11', 9999, 'transfer'),
      posting('open', '2026-11-11', 9999, 'opening_balance'),
      posting('missing-fx', '2026-11-11', 50, 'purchase', { currency: 'EUR' }),
      posting('bad-account', '2026-11-11', 500, 'purchase', {
        lines: [{ accountId: 'gone', amount: 500 }]
      }),
      posting('today', '2026-12-01', 100),
      posting('future', '2026-12-10', 1000)
    );
    const original = structuredClone(book);
    const result = await call(book, 'read_budget_planning_context', { month: '2026-12' });
    expect(result).toMatchObject({
      ok: true,
      changed: false,
      data: {
        month: '2026-12',
        currency: 'PHP',
        coverage: {
          workbookTransactionCount: 529,
          historyFlowCount: 523,
          targetFlowCount: 1,
          nonBudgetFlowCount: 2,
          unresolvedCount: 2,
          outsidePeriodCount: 1
        },
        history: {
          monthsWithRecordedFlows: 2,
          totals: { income: 10000, expense: 775 },
          monthlyAverage: { income: 5000, expense: 387.5 },
          recentMonths: [
            { month: '2026-10', expense: 500 },
            { month: '2026-11', expense: 275 }
          ]
        },
        target: {
          hasSavedSheet: false,
          savedPlans: [],
          postedActuals: { expense: 100 },
          scheduledBills: [
            {
              id: 'rent',
              scheduledBaseTotal: 1380,
              currency: 'USD',
              amountPerOccurrence: 23,
              dueDates: ['2026-12-05']
            }
          ]
        }
      }
    });
    expect(result.data.categories.find((row) => row.categoryId === 'food')).toMatchObject({
      averagePerHistoryMonth: 387.5,
      targetActual: 100
    });
    expect(result.referenceData.evidenceSets[0].source_refs).toEqual([
      ...Array.from({ length: 520 }, (_, index) => 'transaction:small-' + index),
      'transaction:refund',
      'transaction:usd',
      'transaction:salary',
      'transaction:today'
    ]);
    expect(book).toEqual(original);
  });

  it('attributes one split purchase to both categories using the posted FX rounding', async () => {
    const book = workbook();
    book.categories[0].linkedAccountId = 'food-expense';
    book.categories.push({
      id: 'home',
      name: 'Household',
      type: 'expense',
      linkedAccountId: 'home-expense'
    });
    book.accounts.push(
      { id: 'food-expense', name: 'Food expense', group: 'expense' },
      { id: 'home-expense', name: 'Household expense', group: 'expense' }
    );
    book.transactions.push(
      posting('split', '2026-11-01', 3, 'purchase', {
        template: 'expense_paid',
        originalCurrency: 'USD',
        baseAmount: 164.99,
        fxRateToBase: 54.997,
        categorySplits: [
          { categoryId: 'food', amount: 1 },
          { categoryId: 'home', amount: 2 }
        ],
        lines: [
          {
            accountId: 'food-expense',
            direction: 'debit',
            currency: 'USD',
            amount: 1,
            baseAmount: 55
          },
          {
            accountId: 'home-expense',
            direction: 'debit',
            currency: 'USD',
            amount: 2,
            baseAmount: 109.99
          },
          {
            accountId: 'wallet',
            direction: 'credit',
            currency: 'PHP',
            amount: 164.99,
            baseAmount: 164.99
          }
        ]
      })
    );
    const plan = await call(book, 'read_budget_planning_context', { month: '2026-12' });
    expect(plan.data.history.totals.expense).toBe(164.99);
    expect(plan.data.categories).toMatchObject([
      { name: 'Household', historyTotal: 109.99 },
      { name: 'Food', historyTotal: 55 }
    ]);
    const all = await call(book, 'summarize_spending', { groupBy: 'category' });
    expect(all.data).toMatchObject({
      transactionCount: 1,
      grandTotal: 164.99,
      groups: [
        { label: 'Household', total: 109.99 },
        { label: 'Food', total: 55 }
      ]
    });
    const filtered = await call(book, 'summarize_spending', {
      groupBy: 'category',
      categoryId: 'home'
    });
    expect(filtered.data).toMatchObject({
      grandTotal: 109.99,
      totals: { expense: 109.99 },
      transactionCount: 1
    });
    const [firstDebit, secondDebit, funding] = book.transactions[0].lines;
    book.transactions[0].lines = [secondDebit, firstDebit, funding];
    const malformed = await call(book, 'read_budget_planning_context', { month: '2026-12' });
    expect(malformed.data.categories).toMatchObject([
      { name: 'Unresolved split categories', historyTotal: 164.99 }
    ]);
  });

  it('uses separate expense, savings, debt and total outflow measures in follow-up spending questions', async () => {
    const book = workbook();
    book.transactions.push(
      posting('buy', '2026-11-01', 100),
      posting('repay', '2026-11-02', 250, 'debt_principal_payment'),
      posting('save', '2026-11-03', 55, 'savings_contribution'),
      posting('refund', '2026-11-04', 20, 'merchant_refund')
    );
    // A purchase paid from cash moves money; a refund received into cash reverses its expense.
    for (const tx of book.transactions) {
      tx.lines = [
        {
          accountId: 'wallet',
          direction: tx.eventKind === 'merchant_refund' ? 'debit' : 'credit',
          amount: tx.amount,
          baseAmount: tx.amount
        }
      ];
    }
    const ledgerOutflow = buildTransactionTableView(book, { type: 'all' }).totals.outflow;
    expect(ledgerOutflow).toBeGreaterThan(0);
    for (const [type, total] of [
      ['expense', 80],
      ['savings', 55],
      ['debt', 250],
      ['outflow', ledgerOutflow]
    ]) {
      const result = await call(book, 'summarize_spending', { type, groupBy: 'category' });
      expect(result.data.grandTotal).toBe(total);
      expect(result.data.totals[type]).toBe(total);
    }
  });

  it('keeps a partial current month, missing history, and foreign commitments without FX explicit', async () => {
    const book = workbook();
    book.recurringItems[0].currency = 'EUR';
    book.transactions.push(
      posting('today', '2026-12-01', 300),
      posting('invalid', '2026-02-31', 100)
    );
    book.sheets.push({
      id: 'jan',
      monthKey: '2027-01',
      budgets: [{ categoryId: 'food', planned: 1900 }]
    });
    const result = await call(book, 'read_budget_planning_context', { month: '2027-01' });
    expect(result).toMatchObject({
      ok: true,
      data: {
        coverage: { invalidDateCount: 1 },
        history: { monthsWithRecordedFlows: 0, monthlyAverage: null },
        currentMonthToDate: { month: '2026-12', expense: 300 },
        target: {
          hasSavedSheet: true,
          savedPlans: [{ categoryId: 'food', amount: 1900 }],
          scheduledBills: [
            { scheduledBaseTotal: null, currency: 'EUR', warning: expect.any(String) }
          ]
        }
      }
    });
    expect(await call(book, 'read_budget_planning_context', { month: '2026-99' })).toMatchObject({
      ok: false
    });
  });

  it('scopes notes to the open workbook and distinguishes read failures from empty notes', async () => {
    const book = workbook();
    const note = 'x'.repeat(2000) + 'Next page';
    const getItem = vi.fn((key) =>
      key === 'cavalry.notes.draft.main'
        ? JSON.stringify({ text: note, entries: [] })
        : 'another workbook'
    );
    vi.stubGlobal('window', { localStorage: { getItem } });
    const read = (args) =>
      call(book, 'read_workbook_records', { section: 'notes_text', limit: 1, ...args });
    expect((await read({ page: 2 })).data).toMatchObject({
      nextPage: null,
      count: 2,
      rows: [{ offset: 2000, text: 'Next page' }]
    });
    expect(getItem.mock.calls).toEqual([['cavalry.notes.draft.main']]);
    getItem.mockImplementation(() => {
      throw Error('Storage unavailable');
    });
    expect(await read({})).toMatchObject({ ok: false, errors: [{ code: 'notes_unavailable' }] });
  });

  it('returns financial terms, FX and checkpoint summaries without account identifiers, credentials or rollback contents', async () => {
    const book = workbook();
    book.accounts[0].details = {
      creditLimit: 60000,
      dueDay: 25,
      accountNumber: 'private-account',
      email: 'private-user'
    };
    book.fxRates = [{ fromCurrency: 'USD', toCurrency: 'PHP', rate: 59, secret: 'private-rate' }];
    book.checkpoints = [
      {
        checkpoint_id: 'c',
        summary: { applied: 1 },
        changes: [{ human_summary: 'Changed limit', inverse_patch: { secret: 'private-undo' } }]
      }
    ];
    book.accounts[0].statementChecks = [
      { date: '2026-11-01', balance: 1000, currency: 'PHP', extra: 'private-statement' }
    ];
    const accounts = await call(book, 'list_accounts', {});
    expect(accounts.data.accounts[0].statementChecks).toEqual([
      { date: '2026-11-01', balance: 1000, currency: 'PHP' }
    ]);
    expect(accounts.data.accounts[0].financialTerms).toEqual({ creditLimit: 60000, dueDay: 25 });
    for (const section of ['exchange_rates', 'checkpoints', 'bill_payment_links', 'draft_review']) {
      const result = await call(book, 'read_workbook_records', { section });
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain('private-');
      if (section === 'exchange_rates')
        expect(result.data).toMatchObject({ usdToBaseRate: 60, rows: [{ rate: 59 }] });
    }
    expect(JSON.stringify(accounts)).not.toContain('private-');
  });
});
