import { describe, expect, it } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { deserializeWorkbookFromFile, serializeWorkbookForSave } from '@cavalry/finance-core';
import { encodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';
import {
  listChatActions,
  prepareChatPlan
} from '../../src/renderer/features/assistant/cavalry-chat-plans.js';

const today = '2026-09-01';
const month = '2026-09';
const reload = (workbook) =>
  deserializeWorkbookFromFile(serializeWorkbookForSave(workbook, { rejectInvalid: true }).html, {
    rejectInvalid: true
  }).workbook;
function fixture() {
  const book = makeBasicSpendingWorkbook();
  book.accounts.find((a) => a.group === 'equity').subtype = 'opening_balance';
  return reload(book);
}
function run(book, ...actions) {
  let id = 0;
  return prepareChatPlan(
    book,
    { actions: actions.map(([name, args]) => ({ name, arguments: args })) },
    {
      today,
      services: { createId: (prefix) => prefix + '-sample-' + ++id }
    }
  );
}
function discover(book, name, options = {}) {
  return listChatActions(book, { names: [name], ...options }, { today }).result;
}
function verifyUndo(before, plan) {
  const { revisions } = JSON.parse(JSON.stringify(encodeChatChanges(plan.changes)));
  expect(revisions.length).toBeGreaterThan(0);
  let current = reload(plan.workbook);
  for (const rev of revisions.reverse()) {
    const undo = replayChatRevision(current, rev, true);
    expect(undo.conflicts).toEqual([]);
    current = undo.workbook;
  }
  for (const key of [
    'accounts',
    'transactions',
    'categories',
    'counterparties',
    'sheets',
    'recurringItems',
    'settings'
  ])
    expect(current[key], key).toEqual(before[key]);
}

describe('Chat organization and manual editor parity', () => {
  it('handles partial account edits, clears only requested details and saves a matched statement', async () => {
    const book = fixture();
    const create = {
      name: 'Test deposit',
      group: 'asset',
      subtype: 'time_deposit',
      currency: 'PHP',
      placementDate: today,
      maturityDate: '2027-09-01',
      interestRate: 3.125,
      estimatedMaturityAmount: 206.25,
      openingBalance: 200,
      details: { branch: 'Private place', bankAccountType: 'Deposit', accountNumber: '****1234' },
      note: 'Private memo'
    };
    const check = ['check_statement', { account: create.name, date: today, balance: 200 }];
    const plan = await run(
      book,
      ['create_account', create],
      [
        'update_account',
        {
          account: create.name,
          icon: 'bank',
          logoMode: 'icon',
          details: { bankAccountType: 'Term' },
          clearDetails: ['branch']
        }
      ],
      check,
      check,
      ['archive_account', { account: create.name }],
      ['restore_account', { account: create.name }]
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.changes).toHaveLength(5);
    const row = plan.workbook.accounts.at(-1);
    expect(row).toMatchObject({
      name: create.name,
      icon: 'bank',
      note: create.note,
      interestRate: create.interestRate,
      maturityDate: create.maturityDate,
      placementDate: today,
      details: { bankAccountType: 'Term', accountNumber: '****1234' },
      statementChecks: [{ date: today, balance: 200 }]
    });
    expect(row.details).not.toHaveProperty('branch');
    const details = discover(plan.workbook, 'update_account', { query: row.id });
    expect(details.personal_accounts.matched).toBe(1);
    expect(JSON.stringify([plan.result, details])).not.toMatch(/Private|1234/);
    expect(
      await run(plan.workbook, ['check_statement', { account: row.id, date: today, balance: 202 }])
    ).toMatchObject({
      ok: false,
      error: {
        code: 'statement_mismatch',
        message: expect.stringContaining('PHP ledger 200, statement 202, difference 2')
      }
    });
    verifyUndo(book, plan);
  });

  it('removes an unused account with its opening but archives a referenced account', async () => {
    const starter = await run(fixture(), [
      'create_account',
      { name: 'Unused bank', group: 'asset', subtype: 'bank', currency: 'PHP', openingBalance: 150 }
    ]);
    expect(starter).toMatchObject({ ok: true });
    const book = reload(starter.workbook);
    const id = starter.result.actions[0].id;
    const plan = await run(
      book,
      ['delete_account', { accountId: id }],
      ['delete_account', { accountId: 'cash' }],
      ['retire_account', { account: 'credit-card' }]
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.accounts.some((a) => a.id === id)).toBe(false);
    expect(
      plan.workbook.transactions.some(
        (t) => t.id === starter.result.actions[0].opening_transaction_id
      )
    ).toBe(false);
    expect(plan.workbook.accounts.find((a) => a.id === 'cash').isActive).toBe(false);
    expect(plan.result.actions[1].operation).toBe('account.archived');
    expect(plan.result.actions[2].operation).toBe('account.retired');
    verifyUndo(book, plan);
  });

  it('requires the matching current preview to repair an inconsistent account', async () => {
    const book = fixture();
    book.accounts.find((a) => a.id === 'bank').currency = 'USD';
    const row = discover(book, 'repair_account_currency', {
      query: 'bank'
    }).personal_accounts.items.find((a) => a.id === 'bank');
    const target = row.currency_repairs.find((r) => r.target_currency === 'PHP');
    expect(target).toMatchObject({ preview_id: expect.any(String) });
    const args = { accountId: 'bank', targetCurrency: 'PHP', previewId: target.preview_id };
    expect(
      await run(book, ['repair_account_currency', { ...args, previewId: 'stale' }])
    ).toMatchObject({ ok: false, error: { code: 'repair_preview_required' } });
    const plan = await run(book, ['repair_account_currency', args]);
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.accounts.find((a) => a.id === 'bank').currency).toBe('PHP');
    verifyUndo(book, plan);
  });

  it('edits category rules and links while preserving existing postings and blocking referenced deletion', async () => {
    const book = fixture();
    const target = { categoryId: 'food' };
    const prior = book.categories.find((r) => r.id === 'food').linkedAccountId;
    const plan = await run(
      book,
      ['update_category', { category: 'food', description: 'Meals' }],
      ['set_category_rules', { ...target, rules: [{ operator: 'contains', value: 'Cafe' }] }],
      ['set_category_rules', { ...target, rules: [] }],
      ['update_category_link', { ...target, linkedAccountName: 'Meals posting' }],
      ['replace_category_link', target],
      ['archive_category', { category: 'food' }],
      ['restore_category', { category: 'food' }]
    );
    expect(plan).toMatchObject({ ok: true });
    const category = plan.workbook.categories.find((r) => r.id === 'food');
    expect(category.description).toBe('Meals');
    expect(category.autoCategorizeRules).toEqual([]);
    expect(category.linkedAccountId).not.toBe(prior);
    expect(plan.workbook.accounts.find((a) => a.id === prior)).toMatchObject({
      isActive: false,
      name: 'Meals posting'
    });
    expect(plan.workbook.transactions).toEqual(book.transactions);
    expect(await run(book, ['delete_category', target])).toMatchObject({ ok: false });
    verifyUndo(book, plan);
  });

  it('deletes only the explicitly selected unused category, keeping posting accounts as in the editor', async () => {
    const created = await run(fixture(), ['create_category', { name: 'Unused', type: 'expense' }]);
    const book = reload(created.workbook);
    const categoryId = created.result.actions[0].id;
    const plan = await run(book, ['delete_category', { categoryId }]);
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.categories.some((c) => c.id === categoryId)).toBe(false);
    expect(plan.workbook.accounts).toEqual(book.accounts);
    verifyUndo(book, plan);
  });

  it('preserves a dated one-off plan on disk and still imports legacy bills', async () => {
    const book = fixture();
    const line = {
      month,
      category: 'food',
      planned: 125,
      name: 'Rent',
      dueDate: '2026-09-08',
      account: 'cash',
      note: 'Private',
      paymentMethod: 'Cash'
    };
    const plan = await run(
      book,
      ['create_budget_item', line],
      ['create_budget_item', { ...line, name: 'Phone', category: 'transport' }]
    );
    expect(plan).toMatchObject({ ok: true });
    const loaded = reload(plan.workbook);
    expect(loaded.sheets[0].budgetLineItems).toHaveLength(2);
    expect(loaded.recurringItems).toEqual(book.recurringItems);
    verifyUndo(book, plan);
    const [first, second] = loaded.sheets[0].budgetLineItems;
    const advanced = await run(
      loaded,
      [
        'update_budget_item',
        { month, lineItemId: first.id, planned: 130, account: '', dueDate: '' }
      ],
      ['archive_budget_item', { month, lineItemId: first.id }],
      ['restore_budget_item', { month, lineItemId: first.id }],
      ['archive_budget', { month, category: 'food' }],
      ['update_budget_item', { month, lineItemId: second.id, planned: 140 }]
    );
    expect(advanced).toMatchObject({ ok: true });
    expect(advanced.workbook.sheets[0].budgetLineItems).toMatchObject([
      { planned: 130, isActive: false, dueDate: '', accountId: '' },
      { planned: 140, isActive: true }
    ]);
    expect(advanced.workbook.sheets[0].budgets).toEqual([]);
    const plans = discover(advanced.workbook, 'restore_budget_item', { month }).budget_plans;
    expect(plans.items).toHaveLength(2);
    expect(JSON.stringify(plans)).not.toContain('Private');
    verifyUndo(loaded, advanced);
    const legacy = structuredClone(loaded);
    delete legacy.sheets[0].budgetLineItems[0].kind;
    expect(reload(legacy).recurringItems.some((item) => item.name === 'Rent')).toBe(true);
  });

  it('preserves original budget dates and notes through edits, disallows a shadowed item and archives on request', async () => {
    const book = fixture();
    const target = { category: 'food', month };
    const plan = await run(
      book,
      [
        'set_budget',
        {
          ...target,
          planned: 25,
          operation: 'create',
          createdAt: '2026-08-23',
          note: 'Private budget'
        }
      ],
      ['set_budget', { ...target, planned: 30, operation: 'update' }]
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.sheets[0].budgets).toMatchObject([
      { planned: 30, createdAt: '2026-08-23', note: 'Private budget' }
    ]);
    expect(
      await run(plan.workbook, ['create_budget_item', { ...target, planned: 10, name: 'Lunch' }])
    ).toMatchObject({ ok: false });
    verifyUndo(book, plan);
    const archive = await run(plan.workbook, ['archive_budget', target]);
    expect(archive).toMatchObject({ ok: true });
    expect(archive.workbook.sheets[0].budgets).toEqual([]);
  });

  it('renames and archives a counterparty by ID, then restores it without losing the prior memo', async () => {
    const created = await run(fixture(), [
      'create_counterparty',
      { name: 'Vendor', note: 'Private note' }
    ]);
    const book = reload(created.workbook);
    const target = { counterpartyId: book.counterparties[0].id };
    const plan = await run(
      book,
      ['update_counterparty', { ...target, name: 'Coffee vendor', kind: 'merchant' }],
      ['archive_counterparty', target],
      ['restore_counterparty', target]
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.counterparties[0]).toMatchObject({
      name: 'Coffee vendor',
      kind: 'merchant',
      note: 'Private note',
      isActive: true
    });
    expect(JSON.stringify(discover(plan.workbook, 'update_counterparty'))).not.toContain(
      'Private note'
    );
    verifyUndo(book, plan);
  });

  it('paginates discovery, filters by name, and validates each nested input before persistence', async () => {
    const book = fixture();
    book.counterparties = Array.from({ length: 55 }, (_, i) => ({
      id: 'party' + i,
      name: 'Example ' + i,
      isActive: i !== 4
    }));
    const names = ['update_counterparty'];
    expect(listChatActions(book, { names, query: 'example' }).result.counterparties).toMatchObject({
      matched: 54,
      next_offset: 50
    });
    expect(
      listChatActions(book, { names, offset: 50, include_archived: true }).result.counterparties
        .items
    ).toHaveLength(5);
    expect(listChatActions(book, { names, offset: -1 }).ok).toBe(false);
    expect(listChatActions(book, { names, month: '2026-13' }).ok).toBe(false);
    const before = structuredClone(book);
    for (const edit of [
      ['update_account', { account: 'cash', details: { accountNumber: '1234567890123456' } }],
      ['update_account', { account: 'cash', details: { creditLimit: 2.555 } }],
      ['update_account', { account: 'cash', details: { billingDay: 32 } }],
      ['update_account', { account: 'cash', details: { unknownField: 'extra' } }],
      [
        'set_category_rules',
        { categoryId: 'food', rules: [{ value: 'Cafe', allowDuplicate: true }] }
      ],
      ['update_category_link', { categoryId: 'missing', linkedAccountName: 'Nowhere' }],
      ['delete_account', { accountId: book.accounts.find((a) => a.group === 'equity').id }],
      [
        'create_budget_item',
        { month, category: 'food', planned: 12, name: 'Cafe', dueDate: '2026-09-31' }
      ]
    ]) {
      const plan = await run(book, ['archive_category', { category: 'food' }], edit);
      expect(plan, edit[0]).toMatchObject({ ok: false });
      expect(plan).not.toHaveProperty('changes');
    }
    expect(book).toEqual(before);
  });
});
