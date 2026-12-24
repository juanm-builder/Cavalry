import { describe, expect, it } from 'vitest';
import {
  makeBasicSpendingWorkbook,
  makeLine,
  makeMinimalWorkbook,
  makeMultiCurrencyWorkbook,
  makeRefundWorkbook,
  makeTransaction,
  makeTransferWorkbook
} from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import {
  buildAccountsFeatureModel,
  formatAccountMoney
} from '../../src/renderer/features/accounts/account-controller.js';
import { readChatTool } from '../../src/renderer/features/assistant/cavalry-chat-reads.js';

const clock = { today: '2026-08-14', revision: 'rev-4' };
const june = { start_date: '2026-06-01', end_date: '2026-06-30' };

function read(workbook, name = 'analyze_spending', args = {}) {
  const response = readChatTool(workbook, name, args, clock);
  expect(response).toMatchObject({
    ok: true,
    result: { workbook_id: workbook.id, ...clock, currency: 'PHP' }
  });
  return response.result;
}

function compareAccountsScreen(workbook, args = {}) {
  const result = read(workbook, 'get_workbook_context', args);
  const screen = buildAccountsFeatureModel(workbook, {
    asOfDate: args.as_of_date || clock.today,
    showArchived: args.include_archived
  });
  const { assets, liabilities, net_worth } = result.all_account_totals;
  expect(screen.summary).toMatchObject({
    assetCopy: formatAccountMoney(assets, workbook.currency),
    creditCopy: formatAccountMoney(liabilities, workbook.currency),
    netWorthCopy: formatAccountMoney(net_worth, workbook.currency)
  });
  expect(result.accounts).toHaveLength(screen.accountRows.length);
  expect(result.active_accounts).toBe(screen.accountRows.filter((row) => !row.isArchived).length);
  for (const row of screen.accountRows) {
    expect(result.accounts.find((account) => account.id === row.id)).toMatchObject({
      balance: row.balanceCell.value,
      currency: row.balanceCell.currency,
      base_balance: row.balanceCell.baseValue
    });
  }
  return result;
}

describe('explicit record memo access', () => {
  it('reads only a selected record and excludes account details, payee markers and long numbers', () => {
    const book = makeBasicSpendingWorkbook();
    const account = book.accounts.find((a) => a.group === 'asset');
    account.note = 'Deposit 1234-5678';
    account.details = { branch: 'never return' };
    const tx = book.transactions[0];
    tx.note = 'Paid in full\nCavalry payee: Shop';
    book.counterparties = [{ id: 'c1', note: 'vendor' }];
    book.recurringItems = [
      { id: 'r1', note: 'usual', monthOverrides: { '2026-08': { note: 'special' } } }
    ];
    book.sheets = [
      {
        id: 's1',
        monthKey: '2026-08',
        budgets: [{ categoryId: 'food', note: 'limit' }],
        budgetLineItems: [{ id: 'b1', note: 'item' }]
      }
    ];
    const lookup = (kind, recordId, params) =>
      read(book, 'read_record_memo', { kind, recordId, ...params });
    const result = lookup('account', account.id);
    expect(result).toMatchObject({ memo: 'Deposit ••••', masked: true, truncated: false });
    expect(JSON.stringify(result)).not.toMatch(/never return|1234|Paid in full/);
    expect(lookup('transaction', tx.id)).toMatchObject({ memo: 'Paid in full', masked: false });
    expect(lookup('counterparty', 'c1').memo).toBe('vendor');
    expect(lookup('bill', 'r1').memo).toBe('special');
    expect(lookup('bill', 'r1', { month: '2026-07' }).memo).toBe('usual');
    expect(lookup('budget', 'budget:s1:food').memo).toBe('limit');
    expect(lookup('budget_item', 'b1', { month: '2026-08' }).memo).toBe('item');
    account.note = 'n'.repeat(2001);
    expect(lookup('account', account.id)).toMatchObject({
      truncated: true,
      memo: 'n'.repeat(2000)
    });
  });
  it('rejects broad, ambiguous and cross-month requests', () => {
    const book = makeMinimalWorkbook();
    book.counterparties = [
      { id: 'same', note: 'private' },
      { id: 'same', note: 'other' }
    ];
    book.sheets = [
      { id: 's1', monthKey: '2026-08', budgetLineItems: [{ id: 'item', note: 'private' }] }
    ];
    for (const args of [
      {},
      { kind: 'account', recordId: '' },
      { kind: 'transaction', query: '*' },
      { kind: 'counterparty', recordId: 'same' },
      { kind: 'budget_item', recordId: 'item', month: '2026-07' },
      { kind: 'bill', recordId: 'x', month: '2026-13' },
      { kind: 'settings', recordId: 'password' }
    ]) {
      const result = readChatTool(book, 'read_record_memo', args, clock);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain('private');
    }
  });
});

describe('Cavalry desktop ChatGPT queries', () => {
  it('searches linked and fallback payees without searching unrelated memos or account numbers', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.counterparties = [{ id: 'merchant', name: 'Cafe 1234567890', note: 'SECRET' }];
    const [a, b, c, d] = workbook.transactions;
    workbook.transactions = [
      { ...a, counterpartyId: 'merchant', note: 'Payee: SECRET' },
      { ...b, source: 'chat_receipt', note: 'SECRET\nPayee: Cafe Train' },
      { ...c, note: 'Payee: SECRET' },
      { ...d, source: 'chat_statement', note: 'Payee: SECRET\nMemo' }
    ];
    const search = (query) => read(workbook, 'find_transactions', { query });
    const result = search('cAfe');
    expect(result).toMatchObject({
      matched: 2,
      matched_transaction_totals: { spending: 330 },
      transactions: [{ payee: 'Cafe Train' }, { payee: 'Cafe ••••' }]
    });
    expect(JSON.stringify(search(''))).not.toMatch(/SECRET|Memo|1234567890/);
    expect(search('SECRET').matched).toBe(0);
    expect(search('1234567890').matched).toBe(0);
  });

  it('uses the as-of ledger and limits context to active financial accounts and categories', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.transactions.push({ ...workbook.transactions[0], id: 'future', date: '2026-09-07' });
    workbook.accounts.push({ id: 'closed', name: 'Secret', group: 'asset', isActive: false });
    workbook.categories.push({ id: 'former', name: 'Secret', isActive: false });
    workbook.accounts[0].name = 'Cash 1111 2222 3333 4444';
    workbook.accounts[0].note = 'Secret';
    const context = read(workbook, 'get_workbook_context');
    expect(context.accounts.map((a) => a.id)).toEqual([
      'cash',
      'bank',
      'wallet-usd',
      'credit-card'
    ]);
    expect(context.accounts[0]).toMatchObject({
      name: 'Cash ••••',
      balance: -330,
      currency: 'PHP'
    });
    expect(context.accounts[3]).toMatchObject({ balance: 1200, group: 'liability' });
    expect(context.all_account_totals).toEqual({
      assets: -829,
      liabilities: 1200,
      net_worth: -2029
    });
    expect(JSON.stringify(context)).not.toMatch(/1111|Secret|Lunch/);
  });

  it('agrees with the Accounts screen for hidden archived balances, active system rows and past cutoffs', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.accounts.find((a) => a.id === 'bank').isActive = false;
    workbook.accounts.push({
      id: 'unassigned',
      group: 'asset',
      name: 'Unassigned',
      currency: 'PHP',
      isSystem: true
    });
    const current = compareAccountsScreen(workbook);
    expect(current).toMatchObject({ active_accounts: 4, archived_accounts: 1, as_of: clock.today });
    expect(current.warnings).toContain('totals_include_archived_balances');
    expect(current.accounts).toContainEqual(
      expect.objectContaining({ id: 'unassigned', system: true })
    );
    expect(current.accounts.some((a) => a.id === 'bank')).toBe(false);
    const full = compareAccountsScreen(workbook, { include_archived: true });
    expect(full.all_account_totals).toEqual(current.all_account_totals);
    expect(full.accounts).toContainEqual(
      expect.objectContaining({ id: 'bank', archived: true, balance: -499 })
    );
    expect(full.categories).toContainEqual(
      expect.objectContaining({ id: 'archived-shopping', archived: true })
    );
    const as_of_date = '2026-06-02';
    const prior = compareAccountsScreen(workbook, { as_of_date });
    expect(prior.as_of).toBe(as_of_date);
    expect(prior.all_account_totals).toEqual({ assets: -330, liabilities: 0, net_worth: -330 });
    const analysis = read(workbook, 'analyze_spending', {
      start_date: as_of_date,
      end_date: as_of_date
    });
    expect(analysis.totals.spending).toBe(80);
    expect(analysis.position_at_end).toEqual({
      as_of: as_of_date,
      active_accounts: 4,
      ...prior.all_account_totals
    });
  });

  it('distinguishes the current FX valuation from transaction rates and follows Accounts currency fallback', () => {
    const workbook = makeMultiCurrencyWorkbook();
    const transaction = workbook.transactions[0];
    transaction.lines[1] = {
      ...makeLine('wallet-usd', 'credit', 10),
      currency: 'USD',
      baseAmount: 580
    };
    workbook.settings.usdToBaseRate = 60;
    const valued = compareAccountsScreen(workbook);
    expect(valued.all_account_totals.assets).toBe(-600);
    expect(valued.warnings).toContain('balances_use_configured_fx_rates');
    expect(read(workbook).totals.spending).toBe(580);
    workbook.settings.usdToBaseRate = 0;
    const historical = compareAccountsScreen(workbook);
    expect(historical.warnings).toContain('historical_base_balance_used_for_missing_fx_rate');
    expect(historical.all_account_totals.assets).toBe(-580);
    workbook.settings.usdToBaseRate = 60;
    workbook.transactions.push(
      makeTransaction({
        id: 'other-currency',
        date: '2026-07-10',
        amount: 3,
        lines: [makeLine('wallet-usd', 'credit', 3), makeLine('food-expense', 'debit', 3)]
      })
    );
    const mixed = compareAccountsScreen(workbook);
    expect(mixed.all_account_totals.assets).toBe(-583);
    expect(mixed.warnings).toContain('mixed_or_mismatched_account_currencies');
    const prior = compareAccountsScreen(workbook, { as_of_date: '2026-06-30' });
    expect(prior.accounts.find((row) => row.id === 'wallet-usd')).toMatchObject({
      configured_currency: 'USD',
      currency_mismatch: true,
      currency: 'PHP',
      balance: -580,
      base_balance: -600
    });
  });

  it('matches the report for a card purchase followed by a repayment without doubling the outflow', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.transactions = [
      makeTransaction({
        id: 'charge',
        template: 'expense_charged',
        amount: 100,
        categoryId: 'shopping',
        lines: [makeLine('shopping-expense', 'debit', 100), makeLine('credit-card', 'credit', 100)]
      }),
      makeTransaction({
        id: 'repay',
        template: 'liability_payment',
        amount: 100,
        categoryId: 'credit-card-payment',
        lines: [makeLine('credit-card', 'debit', 100), makeLine('bank', 'credit', 100)]
      }),
      ...makeTransferWorkbook().transactions
    ];
    const result = read(workbook);
    expect(result.totals).toMatchObject({
      spending: 100,
      cash_outflow: 100,
      debt_principal: 100,
      net_cash_flow: -100,
      transfer_count: 1
    });
    expect(result.categories).toMatchObject([{ id: 'shopping', purchase_count: 1, total: 100 }]);
    const payments = read(workbook, 'find_transactions', {
      account_id: 'credit-card',
      amount: 100,
      currency: 'PHP',
      kind: 'debt_principal_payment'
    });
    expect(payments).toMatchObject({
      matched: 1,
      transactions: [
        {
          id: 'repay',
          base_spending: 0,
          base_net_cash_flow: -100,
          accounts: [
            { id: 'credit-card', balance_change: -100 },
            { id: 'bank', balance_change: -100 }
          ]
        }
      ]
    });
    const charge = read(workbook, 'find_transactions', { transaction_id: 'charge' });
    expect(charge.transactions).toMatchObject([
      {
        base_spending: 100,
        base_net_cash_flow: 0,
        accounts: [{ id: 'credit-card', balance_change: 100 }]
      }
    ]);
    expect(
      read(workbook, 'find_transactions', { transaction_id: 'charge', amount: 10 })
    ).toMatchObject({
      matched: 0,
      matched_transaction_totals: null
    });
  });

  it('keeps refunds out of purchase frequency and links category changes to the right months', () => {
    const workbook = makeRefundWorkbook();
    workbook.transactions.push({ ...workbook.transactions[0], id: 'july', date: '2026-07-03' });
    workbook.sheets = [
      { id: 's1', monthIndex: 5, budgets: [{ categoryId: 'food', planned: 300 }] },
      { id: 's2', monthIndex: 6, budgets: [{ categoryId: 'food', planned: 400 }] }
    ];
    const result = read(workbook);
    expect(result).toMatchObject({
      start_date: '2026-05-01',
      end_date: '2026-07-31',
      months: [
        { month: '2026-05', totals: null },
        { month: '2026-06', totals: { spending: 1979 }, spending_change: null },
        { month: '2026-07', totals: { spending: 250 }, spending_change: -1729 }
      ],
      budgets: [
        { month: '2026-06', category_id: 'food', month_plan: 300, actual_in_range: 200 },
        { month: '2026-07', category_id: 'food', month_plan: 400, actual_in_range: 250 }
      ]
    });
    expect(result.warnings).toContain('months_without_records');
    expect(result.coverage.months_without_records).toEqual(['2026-05']);
    const found = read(workbook, 'find_transactions', { category_id: 'food', limit: 1, ...june });
    expect(found).toMatchObject({
      matched: 2,
      next_offset: 1,
      matched_category_spending: 200,
      matched_transaction_totals: { spending: 200 },
      transactions: [{ kind: 'merchant_refund', base_spending: -50, base_net_cash_flow: 50 }]
    });
    expect(result.categories.find((row) => row.id === 'food')).toMatchObject({
      purchase_count: 2,
      refund_count: 1,
      total: 450,
      monthly_spending: [null, 200, 250]
    });
    const partial = read(workbook, 'analyze_spending', {
      start_date: '2026-06-05',
      end_date: '2026-07-04'
    });
    expect(partial.budgets[0].actual_in_range).toBe(-50);
    expect(partial.months[1].spending_change).toBeNull();
    expect(partial.warnings).toContain('partial_month');
  });

  it('counts a split receipt once, finds either allocation and redacts notes, references and sensitive fields', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.transactions = [
      {
        ...workbook.transactions[0],
        categoryId: '',
        description: 'Lunch 1234567890',
        categorySplits: [
          { categoryId: 'food', amount: 180 },
          { categoryId: 'transport', amount: 70 }
        ],
        reference: 'SECRET',
        note: 'SECRET',
        rawReceipt: 'SECRET'
      }
    ];
    workbook.settings.auth = 'SECRET';
    const before = structuredClone(workbook);
    const summary = read(workbook);
    expect(summary.totals.spending).toBe(250);
    expect(summary.categories).toMatchObject([
      { id: 'food', total: 180 },
      { id: 'transport', total: 70 }
    ]);
    expect(JSON.stringify(summary)).not.toMatch(/SECRET|Lunch/);
    const search = read(workbook, 'find_transactions', {
      category_id: 'transport',
      query: 'luNCH',
      account_id: 'cash'
    });
    expect(search.transactions).toMatchObject([
      {
        id: 'txn-food-cash',
        amount: 250,
        description: 'Lunch ••••',
        categories: [
          { id: 'food', amount: 180 },
          { id: 'transport', amount: 70 }
        ]
      }
    ]);
    expect(search.matched_category_spending).toBe(70);
    expect(search.matched_transaction_totals.spending).toBe(250);
    expect(JSON.stringify(search)).not.toMatch(/SECRET|1234567890|Category debit/);
    expect(workbook).toEqual(before);
  });

  it('uses all rows for reporting, paginates filtered evidence stably and indicates the end', () => {
    const workbook = makeBasicSpendingWorkbook();
    const sample = workbook.transactions[0];
    workbook.transactions = Array.from({ length: 125 }, (_, index) => ({
      ...sample,
      id: 't' + index
    }));
    expect(read(workbook).totals.spending).toBe(31250);
    const first = read(workbook, 'find_transactions', { ...june, limit: 100 });
    expect(first).toMatchObject({ matched: 125, next_offset: 100 });
    const second = read(workbook, 'find_transactions', { ...june, offset: first.next_offset });
    expect(second).toMatchObject({ matched: 125, next_offset: null });
    expect(first.matched_transaction_totals.spending).toBe(31250);
    expect(first.matched_transaction_totals).toEqual(second.matched_transaction_totals);
    expect(new Set([...first.transactions, ...second.transactions].map((r) => r.id)).size).toBe(
      125
    );
    expect(read(workbook, 'find_transactions', { start_date: '2026-06-02' }).matched).toBe(0);
  });

  it('retains native amounts but reports missing exchange rates and excludes unpriced records', () => {
    const workbook = makeMultiCurrencyWorkbook();
    workbook.transactions.push(
      makeTransaction({
        id: 'eur',
        date: '2026-05-04',
        amount: 7,
        baseAmount: 0,
        originalCurrency: 'EUR',
        categoryId: 'food'
      })
    );
    const summary = read(workbook);
    expect(summary).toMatchObject({
      totals: { spending: 580 },
      coverage: { matched_transactions: 2, excluded_transactions: 1 }
    });
    expect(summary.warnings).toContain('transaction_missing_fx_rate');
    expect(summary.coverage.months_with_excluded_transactions).toEqual(['2026-05']);
    expect(summary.months[0]).toMatchObject({
      month: '2026-05',
      totals: null,
      excluded_transactions: 1
    });
    expect(summary.categories[0].monthly_spending).toEqual([null, 580, null]);
    const search = read(workbook, 'find_transactions');
    expect(search.transactions).toMatchObject([
      { currency: 'USD', amount: 10, base_amount: 580 },
      { currency: 'EUR', amount: 7, base_amount: null, warnings: ['transaction_missing_fx_rate'] }
    ]);
    expect(search).toMatchObject({
      matched_transaction_totals: { spending: 580 },
      excluded_transactions: 1
    });
    const excluded = read(workbook, 'find_transactions', { amount: 7, currency: 'EUR' });
    expect(excluded).toMatchObject({
      matched: 1,
      excluded_transactions: 1,
      matched_transaction_totals: null
    });
    expect(read(workbook, 'find_transactions', { amount: 580, currency: 'USD' }).matched).toBe(0);
  });

  it('keeps legacy and future records searchable with explicit coverage warnings', () => {
    const workbook = makeTransferWorkbook();
    const tx = workbook.transactions[0];
    workbook.transactions = [
      { ...tx, id: 'future', date: '2026-12-24' },
      {
        ...tx,
        id: 'legacy',
        date: '',
        lines: [],
        primaryAccountId: 'cash',
        secondaryAccountId: 'bank'
      }
    ];
    const search = read(workbook, 'find_transactions', { account_id: 'bank' });
    expect(search.transactions).toMatchObject([{ id: 'future' }, { id: 'legacy', date: null }]);
    expect(search.warnings).toEqual(
      expect.arrayContaining(['includes_undated_records', 'range_includes_future_dates'])
    );
    expect(read(workbook, 'get_workbook_context').warnings).toContain('undated_records_excluded');
    expect(read(workbook, 'find_transactions', { ...june }).matched).toBe(0);
    expect(read(workbook).warnings).toContain('no_records_in_range');
  });

  it.each([true, false])(
    'reconciles posted and partial bill payments with a budget sheet present = %s',
    (hasSheet) => {
      const workbook = makeBasicSpendingWorkbook();
      workbook.sheets = hasSheet ? [{ id: 'june', monthIndex: 5 }] : [];
      workbook.recurringItems = [
        {
          id: 'subscription',
          name: 'Streaming',
          accountId: 'bank',
          categoryId: 'subscriptions',
          kind: 'subscription',
          amount: 499,
          currency: 'PHP',
          anchorDate: '2026-06-04',
          frequency: 'Monthly',
          isActive: true
        },
        {
          id: 'lunch',
          name: 'Lunch',
          accountId: 'cash',
          categoryId: 'food',
          kind: 'bill',
          amount: 500,
          currency: 'PHP',
          anchorDate: '2026-06-01',
          frequency: 'Monthly',
          isActive: true
        }
      ];
      workbook.recurringReconciliations = [
        {
          id: 'match',
          recurringItemId: 'lunch',
          occurrenceDate: '2026-06-01',
          transactionId: 'txn-food-cash',
          decision: 'matched',
          method: 'manual',
          allocatedBaseAmount: 250,
          confidence: 100
        }
      ];
      const summary = read(workbook, 'analyze_spending', june);
      expect(summary.warnings.includes('missing_monthly_budget_sheets')).toBe(!hasSheet);
      expect(workbook.sheets).toHaveLength(hasSheet ? 1 : 0);
      expect(summary.paid_bill_count).toBe(1);
      expect(summary.other_bills).toMatchObject([
        {
          category_id: 'food',
          due_date: '2026-06-01',
          status: 'Partial',
          scheduled_amount: 500,
          remaining_amount: 250
        }
      ]);
      expect(JSON.stringify(summary)).not.toMatch(/Streaming|Lunch|txn-food-cash/);
    }
  );

  it('uses the workbook clock across year boundaries and leap days', () => {
    const workbook = makeMinimalWorkbook();
    expect(
      readChatTool(workbook, 'analyze_spending', {}, { today: '2024-03-23' }).result
    ).toMatchObject({
      start_date: '2023-12-01',
      end_date: '2024-02-29',
      coverage: { first_record: null, last_record: null }
    });
    expect(
      readChatTool(workbook, 'analyze_spending', {}, { today: '2026-01-01' }).result
    ).toMatchObject({
      start_date: '2025-10-01',
      end_date: '2025-12-31'
    });
    expect(readChatTool(workbook, 'analyze_spending', { end_date: '9999-12-31' }, clock).ok).toBe(
      true
    );
  });

  it.each([
    ['analyze_spending', { start_date: '2026-02-29' }],
    ['analyze_spending', { start_date: '2026-06-01', end_date: '2025-06-01' }],
    ['analyze_spending', { start_date: '2023-01-01', end_date: '2025-01-01' }],
    ['find_transactions', { end_date: null }],
    ['find_transactions', { start_date: ' 2026-06-01' }],
    ['find_transactions', { limit: 101 }],
    ['find_transactions', { limit: '5' }],
    ['find_transactions', { offset: -1 }],
    ['find_transactions', { query: 'x'.repeat(121) }],
    ['find_transactions', { transaction_id: '  ' }],
    ['find_transactions', { amount: -1 }],
    ['find_transactions', { amount: '10' }],
    ['find_transactions', { currency: 'x' }],
    ['find_transactions', { kind: 'unknown' }],
    ['find_transactions', { account_id: 'ghost' }],
    ['find_transactions', { category_id: 'ghost' }],
    ['find_transactions', { include_notes: true }],
    ['get_workbook_context', { private: true }],
    ['get_workbook_context', { as_of_date: '2026-02-29' }],
    ['get_workbook_context', { include_archived: 'true' }],
    ['toString', {}]
  ])('rejects invalid %s input %o', (name, args) => {
    expect(readChatTool(makeMinimalWorkbook(), name, args, clock)).toMatchObject({
      ok: false,
      error: { code: expect.any(String) }
    });
  });
});
