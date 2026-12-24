import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import {
  deserializeWorkbookFromFile,
  getRecurringOccurrencesForSheet,
  serializeWorkbookForSave
} from '@cavalry/finance-core';
import {
  encodeChatChanges,
  decodeChatChanges,
  replayChatRevision
} from '../../src/shared/cavalry-chat-delta.js';
import { executeCavalryAssistantTool } from '../../src/renderer/features/assistant/cavalry-assistant-tools.js';
import {
  listChatActions,
  prepareChatPlan
} from '../../src/renderer/features/assistant/cavalry-chat-plans.js';

const today = '2026-09-01';
const action = (name, input) => ({ name, arguments: input });
const budget = { month: '2026-09', category: 'food', operation: 'create', planned: 350 };
const bill = {
  name: 'Movies',
  category: 'subscriptions',
  account: 'bank',
  dueDate: '2026-09-10',
  amount: 200,
  frequency: 'Monthly'
};

function run(workbook, ...actions) {
  let count = 0;
  const services = { createId: (prefix) => prefix + '-plan-' + ++count };
  return prepareChatPlan(workbook, { actions }, { today, services });
}

describe('Local Cavalry financial proposals', () => {
  it('returns an explicitly uncommitted proposal after validation and never calls persistence', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const stageCommandResult = vi.fn();
    const commitCommandResult = vi.fn();
    const result = await executeCavalryAssistantTool(action('set_budget', budget), {
      getWorkbook: () => workbook,
      stageCommandResult,
      commitCommandResult
    });
    expect(result).toMatchObject({
      ok: true,
      changed: false,
      lifecycle: 'proposed',
      status: 'proposal_ready',
      persistence: { durable: false },
      commitStatus: 'not_attempted',
      verificationStatus: 'not_attempted'
    });
    expect(commitCommandResult).not.toHaveBeenCalled();
    expect(stageCommandResult).toHaveBeenCalledOnce();
    expect(workbook.sheets).toEqual([]);
  });

  it('lists only supported actions, hides host fields and limits tracker details', () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.recurringItems = [
      { id: 'bill1', name: 'Gym 1234567890123', note: 'private' },
      { id: 'archived', isActive: false }
    ];
    const listing = listChatActions(workbook);
    const advertised = listing.result.actions.map(({ name }) => name);
    expect(advertised).toEqual(
      expect.arrayContaining([
        'archive_account',
        'archive_bill',
        'archive_budget',
        'archive_budget_item',
        'archive_category',
        'archive_counterparty',
        'auto_assign_category_icons',
        'check_statement',
        'create_account',
        'create_bill',
        'create_budget_item',
        'create_category',
        'create_counterparty',
        'customize_dashboard',
        'delete_account',
        'delete_category',
        'pay_bill',
        'reconcile_bill',
        'rename_category',
        'rename_workbook',
        'repair_account_currency',
        'replace_category_link',
        'restore_account',
        'restore_bill',
        'restore_budget_item',
        'restore_category',
        'restore_counterparty',
        'retire_account',
        'set_budget',
        'set_category_rules',
        'set_exchange_rate',
        'track_transaction',
        'update_account',
        'update_bill',
        'update_budget_item',
        'update_category',
        'update_category_link',
        'update_counterparty'
      ])
    );
    expect(advertised).not.toContain('save_workbook');
    for (const name of advertised) {
      const definition = listChatActions(workbook, { names: [name] });
      expect(definition.result.actions[0]).toMatchObject({
        name,
        parameters: { type: 'object', additionalProperties: false }
      });
      expect(definition.result.actions[0]).not.toHaveProperty('run');
    }
    expect(listing.result).not.toHaveProperty('trackers');
    const details = listChatActions(workbook, { names: ['create_bill', 'update_bill'] });
    expect(details.result.trackers).toEqual([{ id: 'bill1', name: 'Gym ••••' }]);
    expect(details.result.actions[0].parameters.required).toContain('dueDate');
    expect(JSON.stringify(details)).not.toMatch(
      /private|allowDuplicate|confirmed|expectedTargetState|isActive/
    );
    expect(listChatActions(workbook, { names: ['delete_workbook'] }).ok).toBe(false);
    expect(listChatActions(workbook, { names: [] }).ok).toBe(false);
  });

  it('restores archived targets, creates a merchant and sets the effective USD rate with separate recovery', async () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.accounts.find((account) => account.id === 'bank').isActive = false;
    workbook.categories.find((category) => category.id === 'food').isActive = false;
    const original = structuredClone(workbook);
    const plan = await run(
      workbook,
      action('restore_account', { account: 'bank' }),
      action('restore_category', { category: 'food' }),
      action('create_counterparty', { name: 'Cafe 1234567890', kind: 'merchant' }),
      action('set_exchange_rate', { usdRate: 59.05 })
    );
    expect(plan).toMatchObject({ ok: true });
    expect(workbook).toEqual(original);
    expect(plan.workbook.accounts.find((item) => item.id === 'bank').isActive).toBe(true);
    expect(plan.workbook.categories.find((item) => item.id === 'food').isActive).toBe(true);
    expect(plan.workbook.counterparties).toMatchObject([
      { name: 'Cafe 1234567890', kind: 'merchant' }
    ]);
    expect(plan.workbook.settings.usdToBaseRate).toBe(59.05);
    expect(plan.workbook.transactions).toEqual(workbook.transactions);
    expect(plan.result.actions[2]).toMatchObject({ label: 'Cafe ••••' });
    expect(plan.result.actions[3]).toMatchObject({ usd_rate: 59.05, currency: 'PHP' });
    expect(JSON.stringify(plan.result)).not.toContain('1234567890');
    const { revisions } = JSON.parse(JSON.stringify(encodeChatChanges(plan.changes)));
    expect(revisions).toHaveLength(4);
    let current = plan.workbook;
    for (const revision of revisions.reverse()) {
      const undo = replayChatRevision(current, revision, true);
      expect(undo.conflicts).toEqual([]);
      current = undo.workbook;
    }
    expect(current).toEqual(original);
  });

  it('restores all five types of organization changes after a file round trip', async () => {
    const source = readFileSync(
      new URL('../../../../examples/workbooks/chat-demo.html', import.meta.url),
      'utf8'
    );
    const load = (html) => deserializeWorkbookFromFile(html, { rejectInvalid: true }).workbook;
    const workbook = load(source);
    const account = workbook.accounts.find((row) => row.id === 'demo_gcash');
    const category = workbook.categories.find((row) => row.id === 'demo_category_dining');
    account.isActive = false;
    category.isActive = false;
    category.icon = '';
    const plan = await run(
      workbook,
      action('restore_account', { account: account.id }),
      action('restore_category', { category: category.id }),
      action('create_counterparty', { name: 'Fictional Cafe', kind: 'merchant' }),
      action('set_exchange_rate', { usdRate: 61.25 }),
      action('auto_assign_category_icons', { scope: 'active' })
    );
    expect(plan).toMatchObject({ ok: true });
    const { revisions } = JSON.parse(JSON.stringify(encodeChatChanges(plan.changes)));
    let current = load(serializeWorkbookForSave(plan.workbook, { rejectInvalid: true }).html);
    expect(current.settings.usdToBaseRate).toBe(61.25);
    expect(current.counterparties.at(-1).name).toBe('Fictional Cafe');
    for (const revision of revisions.reverse()) {
      const undo = replayChatRevision(current, revision, true);
      expect(undo.conflicts).toEqual([]);
      current = undo.workbook;
    }
    expect(current.accounts.find((row) => row.id === account.id)).toEqual(account);
    expect(current.categories.find((row) => row.id === category.id)).toEqual(category);
    expect(current.settings).toEqual(workbook.settings);
    expect(current.counterparties).toEqual(workbook.counterparties);
    expect(current.transactions).toEqual(workbook.transactions);
  });

  it('reverses individual active icon assignments and skips a repeated request', async () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.categories[0].isActive = false;
    workbook.categories[1].isSystem = true;
    const original = structuredClone(workbook);
    const assign = action('auto_assign_category_icons', { scope: 'active', includeSystem: false });
    const plan = await run(workbook, assign);
    expect(plan).toMatchObject({ ok: true });
    expect(workbook).toEqual(original);
    expect(plan.workbook.categories.slice(0, 2)).toEqual(original.categories.slice(0, 2));
    const { revisions } = JSON.parse(JSON.stringify(encodeChatChanges(plan.changes)));
    expect(revisions.length).toBeGreaterThan(1);
    expect(plan.result.actions[0].updated_count).toBe(revisions.length);
    let current = plan.workbook;
    for (const revision of revisions.reverse()) {
      expect(revision.fields).toMatchObject([{ field: 'categories' }]);
      expect(revision.fields[0].rows).toHaveLength(1);
      const undo = replayChatRevision(current, revision, true);
      expect(undo.conflicts).toEqual([]);
      current = undo.workbook;
    }
    expect(current).toEqual(original);
    expect(await run(plan.workbook, assign)).toMatchObject({ ok: true, changes: [] });
  });

  it('refuses a conflicting FX source and skips an unchanged rate without writing', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const update = action('set_exchange_rate', { usdRate: 58 });
    expect(await run(workbook, update)).toMatchObject({ ok: true, changes: [] });
    workbook.fxRates = [{ fromCurrency: 'USD', toCurrency: 'PHP', rate: 60 }];
    const plan = await run(workbook, action('create_counterparty', { name: 'Cafe' }), update);
    expect(plan).toMatchObject({ ok: false, error: { code: 'rate_conflict' } });
    expect(workbook.counterparties).toEqual([]);
    expect(plan).not.toHaveProperty('changes');
  });

  it('stages related category, rule and budget edits in order with a snapshot per action', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const before = structuredClone(workbook);
    const plan = await run(
      workbook,
      action('create_category', {
        name: 'Snacks',
        type: 'expense',
        autoCategorizeRules: [{ value: 'Baker' }]
      }),
      action('rename_category', { category: 'Snacks', name: 'Coffee' }),
      action('update_category', {
        category: 'Coffee',
        color: '#aa0099',
        autoCategorizeRules: [{ operator: 'starts_with', value: 'Cafe' }]
      }),
      action('set_budget', { ...budget, category: 'Coffee', note: 'private' }),
      action('set_budget', { ...budget, category: 'Coffee', operation: 'update', planned: 550 })
    );
    expect(plan).toMatchObject({ ok: true });
    expect(workbook).toEqual(before);
    expect(plan.changes).toHaveLength(5);
    const delta = JSON.parse(JSON.stringify(encodeChatChanges(plan.changes)));
    expect(decodeChatChanges(delta).at(-1).after).toEqual(plan.workbook);
    let undo = plan.workbook;
    for (const revision of delta.revisions.reverse()) {
      const inverse = replayChatRevision(undo, revision, true);
      expect(inverse.conflicts).toEqual([]);
      undo = inverse.workbook;
    }
    expect(undo).toEqual(before);
    expect(plan.changes[0].before).toEqual(before);
    for (let i = 1; i < plan.changes.length; i++)
      expect(plan.changes[i].before).toEqual(plan.changes[i - 1].after);
    expect(plan.changes[0].after.categories.at(-1).name).toBe('Snacks');
    const category = plan.workbook.categories.find((row) => row.name === 'Coffee');
    expect(category).toMatchObject({
      color: '#aa0099',
      autoCategorizeRules: [{ value: 'Baker' }, { value: 'Cafe' }]
    });
    expect(plan.workbook.sheets[0].budgets).toMatchObject([
      { categoryId: category.id, planned: 550, note: 'private' }
    ]);
    expect(plan.workbook.transactions).toEqual(before.transactions);
    expect(plan.result.actions.at(-1)).toMatchObject({
      category_id: category.id,
      planned: 550,
      month: budget.month
    });
    expect(JSON.stringify(plan.result)).not.toMatch(/private|Baker|Cafe/);
  });

  it('creates a personal account, preserves its opening transaction, and returns the stable ID', async () => {
    const workbook = makeBasicSpendingWorkbook();
    workbook.accounts.find((item) => item.group === 'equity').subtype = 'opening_balance';
    const plan = await run(
      workbook,
      action('create_account', {
        name: 'Jar',
        group: 'asset',
        subtype: 'cash',
        currency: 'PHP',
        openingBalance: 50
      }),
      action('update_account', { account: 'Jar', name: 'Savings jar' })
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.workbook.transactions).toHaveLength(workbook.transactions.length + 1);
    expect(plan.workbook.transactions.at(-1)).toMatchObject({ date: today, amount: 50 });
    expect(plan.workbook.accounts.at(-1)).toMatchObject({
      name: 'Savings jar',
      id: plan.result.actions[0].id
    });
  });

  it('fails closed if a missing opening-equity account would silently drop an opening balance', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const plan = await run(
      workbook,
      action('create_account', {
        name: 'Jar',
        group: 'asset',
        subtype: 'cash',
        currency: 'PHP',
        openingBalance: 50
      })
    );
    expect(plan).toMatchObject({ ok: false, error: { code: 'opening_balance_missing' } });
    expect(workbook.accounts.some((item) => item.name === 'Jar')).toBe(false);
  });

  it('changes a single scheduled month without posting payments', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const plan = await run(
      workbook,
      action('create_bill', bill),
      action('update_bill', { bill: 'Movies', scope: 'month', monthKey: '2026-10', amount: 315 })
    );
    expect(plan).toMatchObject({ ok: true });
    expect(plan.result.actions[1]).toMatchObject({
      tracker_only: true,
      scope: 'month',
      month: '2026-10'
    });
    expect(
      ['2026-09', '2026-10', '2026-11'].map(
        (monthKey) => getRecurringOccurrencesForSheet(plan.workbook, { monthKey })[0].originalAmount
      )
    ).toEqual([200, 315, 200]);
    expect(plan.workbook.transactions).toEqual(workbook.transactions);
  });

  it('rejects duplicate trackers and drops the whole staged batch on a confirmation request', async () => {
    const workbook = makeBasicSpendingWorkbook();
    const before = structuredClone(workbook);
    const plan = await run(
      workbook,
      action('set_budget', budget),
      action('create_bill', bill),
      action('create_bill', bill)
    );
    expect(plan).toMatchObject({ ok: false, error: { code: 'confirmation_required' } });
    expect(plan).not.toHaveProperty('changes');
    expect(workbook).toEqual(before);
  });

  it.each([
    action('restore_account', { account: 'bank' }),
    action('restore_category', { category: 'food' }),
    action('create_counterparty', { name: 'Cafe', apiKey: 'private' }),
    action('create_counterparty', { name: 'Cafe', kind: 'invalid' }),
    action('set_exchange_rate', { usdRate: 0 }),
    action('set_exchange_rate', { usdRate: 57.135 }),
    action('auto_assign_category_icons', { scope: 'all', confirmed: true }),
    action('archive_category', { category: 'food', confirmed: true }),
    action('delete_account', { account: 'cash' }),
    action('create_bill', { ...bill, allowDuplicate: true }),
    action('update_bill', { bill: 'Movies', isActive: false, scope: 'series' }),
    action('update_account', { account: 'food-expense', name: 'Cash' }),
    action('set_budget', { ...budget, planned: 0.001 }),
    action('set_budget', { ...budget, operation: 'update' }),
    action('set_budget', { ...budget, month: '2026-90' }),
    action('update_category', { category: 'food', autoCategorizeRules: [] }),
    action('update_category', {
      category: 'food',
      autoCategorizeRules: [{ operator: 'unsafe', value: 'foo' }]
    }),
    action('set_budget', { ...budget, approvedByUser: true }),
    action('save_workbook', {}),
    action('navigate', {}),
    action('create_account', '{}')
  ])('rejects unauthorized or invalid action %o', async (candidate) => {
    const workbook = makeBasicSpendingWorkbook();
    const before = structuredClone(workbook);
    const result = await run(workbook, candidate);
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('workbook');
    expect(workbook).toEqual(before);
  });
});
