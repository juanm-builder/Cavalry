import { describe, expect, it } from 'vitest';
import { buildDashboardActivityViewModel, getPeriodActivitySummary } from '@cavalry/finance-core';
import {
  cloneFixture,
  makeIncomeAndExpenseWorkbook,
  makeLine,
  makeTransaction
} from '../fixtures/core-workbook-fixtures.js';

const asOfDate = '2026-06-15';

describe('Dashboard activity', () => {
  it('uses posted cash movements, keeps split expenses and refunds signed, and excludes future entries', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    const split = makeTransaction({
      id: 'split-purchase',
      date: '2026-04-02',
      template: 'expense_charged',
      categoryId: 'food',
      originalCurrency: 'USD',
      amount: 3,
      baseAmount: 175,
      lines: [
        makeLine('food-expense', 'debit', 58.33),
        makeLine('transport-expense', 'debit', 116.67),
        makeLine('credit-card', 'credit', 58.33),
        makeLine('credit-card', 'credit', 116.67)
      ]
    });
    split.categorySplits = [
      { categoryId: 'food', amount: 1 },
      { categoryId: 'transport', amount: 2 }
    ];
    workbook.transactions.push(
      split,
      makeTransaction({
        id: 'returned',
        date: asOfDate,
        template: 'merchant_refund',
        categoryId: 'food',
        amount: 10,
        lines: [makeLine('cash', 'debit', 10), makeLine('food-expense', 'credit', 10)]
      }),
      makeTransaction({
        id: 'later',
        date: '2026-06-16',
        amount: 25,
        categoryId: 'food',
        lines: [makeLine('cash', 'credit', 25), makeLine('food-expense', 'debit', 25)]
      })
    );
    const original = cloneFixture(workbook);
    const model = buildDashboardActivityViewModel(workbook, { asOfDate });
    const summary = getPeriodActivitySummary(workbook, { start: '2026-01-01', end: asOfDate });
    expect(model.transactions).toHaveLength(7);
    expect(model.transactions[0]).toMatchObject({
      id: 'returned',
      cashFlow: 10,
      spending: [{ id: 'food', name: 'Food', amount: -10 }]
    });
    expect(model.transactions.at(-1)).toMatchObject({
      id: 'split-purchase',
      cashFlow: 0,
      currency: 'USD',
      amount: 3,
      category: 'Food · Transport',
      spending: [
        { id: 'food', amount: 58.33 },
        { id: 'transport', amount: 116.67 }
      ],
      legs: [{ accountId: 'credit-card', change: 175, balanceAfter: 175 }]
    });
    expect(model.transactions.reduce((sum, tx) => sum + tx.cashFlow, 0)).toBe(summary.net);
    expect(
      model.transactions.flatMap((tx) => tx.spending).reduce((sum, part) => sum + part.amount, 0)
    ).toBeCloseTo(summary.expense);
    expect(model.totalAssets).toBe(49181);
    expect(model.totalLiabilities).toBe(1375);
    expect(workbook).toEqual(original);
  });

  it('carries balances from prior years, preserves same-day posting order, and includes a crossing week', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    workbook.transactions = [
      makeTransaction({
        id: 'initial',
        date: '2025-12-28',
        template: 'opening_balance',
        amount: 80,
        lines: [makeLine('cash', 'debit', 80), makeLine('opening_balance_equity', 'credit', 80)]
      }),
      makeTransaction({
        id: 'prior',
        date: '2025-12-29',
        amount: 25,
        categoryId: 'food',
        lines: [makeLine('cash', 'credit', 25), makeLine('food-expense', 'debit', 25)]
      }),
      makeTransaction({
        id: 'z-first',
        date: '2026-01-01',
        template: 'transfer',
        amount: 30,
        lines: [makeLine('bank', 'debit', 30), makeLine('cash', 'credit', 30)]
      }),
      makeTransaction({
        id: 'a-second',
        date: '2026-01-01',
        template: 'debt_payment',
        amount: 8,
        lines: [makeLine('credit-card', 'debit', 8), makeLine('cash', 'credit', 8)]
      })
    ];
    const { transactions, netWorth } = buildDashboardActivityViewModel(workbook, {
      asOfDate: '2026-01-01'
    });
    expect(transactions).toMatchObject([
      {
        id: 'a-second',
        cashFlow: -8,
        spending: [],
        legs: [
          { accountId: 'credit-card', change: -8, balanceAfter: -8 },
          { accountId: 'cash', change: -8, balanceAfter: 17 }
        ]
      },
      {
        id: 'z-first',
        cashFlow: 0,
        spending: [],
        legs: [
          { accountId: 'bank', change: 30, balanceAfter: 30 },
          { accountId: 'cash', change: -30, balanceAfter: 25 }
        ]
      },
      { id: 'prior', cashFlow: -25, legs: [{ accountId: 'cash', change: -25, balanceAfter: 55 }] }
    ]);
    expect(netWorth).toBe(55);
  });

  it('keeps native balances separate from base valuations, including archived and system accounts', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    const wallet = workbook.accounts.find((a) => a.id === 'wallet-usd');
    wallet.isActive = false;
    wallet.subtype = 'savings';
    workbook.accounts.find((a) => a.id === 'bank').isSystem = true;
    workbook.transactions = [
      makeTransaction({
        id: 'opening',
        template: 'opening_balance',
        originalCurrency: 'USD',
        amount: 4,
        baseAmount: 200,
        lines: [
          { ...makeLine('wallet-usd', 'debit', 4), currency: 'USD', baseAmount: 200 },
          makeLine('opening_balance_equity', 'credit', 200)
        ]
      })
    ];
    const model = buildDashboardActivityViewModel(workbook, { asOfDate });
    expect(model.netWorth).toBe(232);
    expect(model.accounts.find((a) => a.id === wallet.id)).toMatchObject({
      currency: 'USD',
      type: 'savings',
      balance: 4,
      baseBalance: 232,
      archived: true
    });
    expect(model.accounts.find((a) => a.id === 'bank').system).toBe(true);
    expect(model.accounts.some((a) => a.group === 'equity')).toBe(false);
    expect(model.transactions[0]).toMatchObject({
      cashFlow: 0,
      spending: [],
      legs: [{ accountId: wallet.id, change: 4, balanceAfter: 4 }]
    });

    workbook.transactions.push(
      makeTransaction({
        id: 'legacy',
        date: asOfDate,
        amount: 15,
        categoryId: 'food',
        lines: [makeLine('wallet-usd', 'credit', 15), makeLine('food-expense', 'debit', 15)]
      })
    );
    const mixed = buildDashboardActivityViewModel(workbook, { asOfDate });
    expect(mixed.accounts.find((a) => a.id === wallet.id)).toMatchObject({
      hasCurrencyMismatch: true,
      currency: 'PHP',
      balance: 185,
      baseBalance: 185
    });
    expect(mixed.transactions[1].legs[0]).toEqual({
      accountId: wallet.id,
      change: 200,
      balanceAfter: 200
    });
  });

  it('keeps unresolved FX in account history without guessing cash flow or spending', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    workbook.transactions = [
      makeTransaction({
        originalCurrency: 'USD',
        amount: 5,
        baseAmount: 0,
        categoryId: 'food',
        lines: [
          { ...makeLine('wallet-usd', 'credit', 5), currency: 'USD', baseAmount: 0 },
          { ...makeLine('food-expense', 'debit', 5), currency: 'USD', baseAmount: 0 }
        ]
      })
    ];
    const model = buildDashboardActivityViewModel(workbook, { asOfDate });
    expect(model.unresolvedCount).toBe(1);
    expect(model.transactions[0]).toMatchObject({
      cashFlow: 0,
      spending: [],
      legs: [{ change: -5, balanceAfter: -5 }]
    });
  });
});
