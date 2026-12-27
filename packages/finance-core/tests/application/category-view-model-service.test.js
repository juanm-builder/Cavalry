// Locks down browser-safe category selector and route projections.

import { describe, expect, it } from 'vitest';

import {
  buildCategoryActivity,
  buildCategoryRouteViewModel,
  buildCategorySelectorOptions,
  getCategoryViewItems
} from '@cavalry/finance-core/application/categories/category-view-model-service.js';
import { makeNormalAccountWorkbook } from '../fixtures/account-scenarios.js';

function makeWorkbook() {
  const workbook = makeNormalAccountWorkbook();
  workbook.categories.push(
    {
      id: 'emergency-fund',
      name: 'Emergency Fund',
      type: 'savings',
      currency: 'PHP',
      isActive: true,
      linkedAccountId: 'cash'
    },
    {
      id: 'old-food',
      name: 'Old Food',
      type: 'expense',
      currency: 'PHP',
      isActive: false,
      linkedAccountId: 'food-expense'
    }
  );
  return workbook;
}

function categorySelectorValues(workbook, options) {
  return buildCategorySelectorOptions(workbook, options).map((option) => option.value);
}

describe('category view model service', () => {
  it('builds active expense selector options for expense templates', () => {
    const options = buildCategorySelectorOptions(makeWorkbook(), {
      template: 'expense_paid',
      selectedValue: 'food'
    });

    expect(options.map((option) => option.value)).toEqual(['food']);
    expect(options[0]).toMatchObject({
      label: 'Food • expense',
      selected: true,
      isArchived: false,
      linkedAccountId: 'food-expense'
    });
  });

  it('uses template category types for income, debt, savings, and transfer selectors', () => {
    const workbook = makeWorkbook();

    expect(categorySelectorValues(workbook, { template: 'income_received' })).toEqual(['salary']);
    expect(categorySelectorValues(workbook, { template: 'debt_payment' })).toEqual([
      'credit-card-payment'
    ]);
    expect(categorySelectorValues(workbook, { categoryTypes: ['savings'] })).toEqual([
      'emergency-fund'
    ]);
    expect(buildCategorySelectorOptions(workbook, { template: 'transfer' })).toEqual([]);
  });

  it('keeps hidden categories out of selectors by default', () => {
    const workbook = makeWorkbook();

    expect(
      getCategoryViewItems(workbook, {
        template: 'expense_paid'
      }).map((category) => category.id)
    ).toEqual(['food']);
    expect(
      getCategoryViewItems(workbook, {
        template: 'expense_paid',
        includeHidden: true
      }).map((category) => category.id)
    ).toEqual(['food', 'old-food']);
  });

  it('builds route view model with hidden categories sorted last', () => {
    const workbook = makeWorkbook();
    const before = JSON.stringify(workbook);
    const model = buildCategoryRouteViewModel(workbook, {
      includeHidden: true
    });

    expect(JSON.stringify(workbook)).toBe(before);
    expect(model.categoryCount).toBe(5);
    expect(model.hiddenCount).toBe(1);
    expect(model.categories.map((category) => category.value)).toEqual([
      'credit-card-payment',
      'food',
      'salary',
      'emergency-fund',
      'old-food'
    ]);
    expect(model.categories.at(-1)).toMatchObject({
      value: 'old-food',
      label: 'Old Food',
      isArchived: true
    });
  });

  it('handles missing workbooks and unknown templates defensively', () => {
    expect(buildCategorySelectorOptions(null, { template: 'expense_paid' })).toEqual([]);
    expect(buildCategoryRouteViewModel(null, { includeHidden: true })).toEqual({
      categoryCount: 0,
      hiddenCount: 0,
      categories: []
    });
    expect(categorySelectorValues(makeWorkbook(), { template: 'not_real' })).toEqual(['food']);
  });
});

describe('category activity across devices', () => {
  const workbook = {
    currency: 'PHP',
    accounts: [],
    categories: [
      { id: 'meals', type: 'expense' },
      { id: 'old', type: 'expense', isActive: false },
      { id: 'salary', type: 'income' },
      { id: 'savings', type: 'savings' },
      { id: 'card', type: 'debt' }
    ],
    transactions: [
      {
        id: 'receipt',
        date: '2026-08-01',
        template: 'expense_paid',
        categoryId: 'old',
        categorySplits: [
          { categoryId: 'old', amount: 1 },
          { categoryId: 'meals', amount: 2 }
        ],
        amount: 3,
        baseAmount: 10,
        currency: 'USD'
      },
      {
        id: 'return',
        date: '2026-08-02',
        template: 'merchant_refund',
        categoryId: 'meals',
        amount: 1,
        baseAmount: 1
      },
      {
        id: 'salary',
        date: '2026-08-03',
        template: 'income_received',
        categoryId: 'salary',
        amount: 50,
        baseAmount: 50
      },
      {
        id: 'saved',
        date: '2026-08-03',
        eventKind: 'savings_contribution',
        categoryId: 'savings',
        amount: 5,
        baseAmount: 5
      },
      {
        id: 'debt',
        date: '2026-08-03',
        eventKind: 'debt_principal_payment',
        template: 'debt_payment',
        categoryId: 'card',
        amount: 4,
        baseAmount: 4
      },
      {
        id: 'next',
        date: '2026-09-30',
        template: 'expense_paid',
        categoryId: 'meals',
        amount: 100,
        baseAmount: 100
      }
    ]
  };
  it('counts each split cent once, deducts refunds, and compares like categories even if one is hidden', () => {
    const { rows, totals } = buildCategoryActivity(workbook, { rangeEnd: '2026-08-31' });
    expect(totals).toEqual({ expense: 9, income: 50, savings: 5, debt: 4, outgoing: 18 });
    expect(rows).toMatchObject([
      { id: 'meals', spent: 5.67, percent: 63, shareLabel: 'spending' },
      { id: 'old', spent: 3.33, percent: 37, shareLabel: 'spending' },
      { id: 'salary', percent: 100, shareLabel: 'income' },
      { id: 'savings', amountTone: 'good', percent: 100, shareLabel: 'savings' },
      { id: 'card', amountTone: 'good', percent: 100, shareLabel: 'debt payments' }
    ]);
  });
  it('distinguishes a net refund from new spending and omits activity outside the period', () => {
    const result = buildCategoryActivity(workbook, {
      rangeStart: '2026-08-02',
      rangeEnd: '2026-08-02'
    });
    expect(result.totals.outgoing).toBe(-1);
    expect(result.rows[0]).toMatchObject({
      spent: -1,
      amountTone: 'good',
      activityLabel: 'Refunded',
      percent: 100,
      shareLabel: 'expense activity'
    });
    expect(result.rows.slice(1).every((row) => row.percent === 0)).toBe(true);
  });
});
