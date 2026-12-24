import {
  getConfiguredFxRate,
  normalizeBudgetLineItem,
  normalizeDateKey
} from '@cavalry/finance-core';
import { createBudgetController } from '../budgets/budget-controller.js';
import { chatLabel } from './cavalry-chat-reads.js';
import {
  shape,
  textField,
  choices,
  money,
  currency,
  memo,
  named,
  invalid,
  rejected,
  page
} from './cavalry-chat-plan-support.js';

const period = {
  month: textField('Plan month YYYY-MM.', { pattern: '^[1-9][0-9]{3}-(0[1-9]|1[0-2])$' }),
  sheetId: textField('Specify the exact sheet ID if multiple sheets share a month.')
};
const category = textField('Category ID or unique name.');
const planned = { ...money, minimum: 0.01 };
const sheetMonth = (book, sheet) =>
  sheet.monthKey || book.year + '-' + String(sheet.monthIndex + 1).padStart(2, '0');

function targetSheet(workbook, args) {
  const rows = workbook.sheets.filter(
    (sheet) =>
      sheetMonth(workbook, sheet) === args.month && (!args.sheetId || args.sheetId === sheet.id)
  );
  if (rows.length > 1 || (!rows.length && args.sheetId))
    return { error: 'Choose one exact sheet ID for this month.' };
  return { sheet: rows[0] };
}

function budgetCommand(archive) {
  return (workbook, args, { today, services }) => {
    const { sheet, error } = targetSheet(workbook, args);
    if (error) return invalid(error);
    if (archive && !sheet) return invalid('No budget sheet exists for this month.');
    const target = named(workbook.categories, args.category);
    if (!target || (!archive && target.isActive === false))
      return invalid('Choose a unique budget category.');
    if (args.currency && args.currency.toUpperCase() !== workbook.currency)
      return invalid('Enter the plan in the workbook base currency.');
    const existing = sheet?.budgets?.find((b) => b.categoryId === target.id);
    const payload = { sheetId: sheet?.id, categoryId: target.id };
    if (!archive) {
      Object.assign(payload, {
        rangeStart: args.month + '-01',
        rangeEnd: args.month + '-01',
        operation: args.operation,
        planned: args.planned,
        createdAt: args.createdAt ?? existing?.createdAt ?? today,
        note: args.note ?? existing?.note ?? ''
      });
    }
    const result = createBudgetController(services).handleAction(
      { type: archive ? 'archive-budget' : 'save-budget', payload },
      { workbook }
    );
    if (!result.ok) return rejected(result);
    const details = result.events[0].payload;
    if (archive && details.lineItemIds?.length) {
      // The legacy archive routine also derives direct totals from unrelated line items.
      // Do not turn those other itemized plans into fixed category budgets.
      result.workbook.sheets.find((s) => s.id === sheet.id).budgets = (sheet.budgets || []).filter(
        (b) => b.categoryId !== target.id
      );
    }
    return {
      ok: true,
      workbook: result.workbook,
      summary: {
        id: details.budgetId || 'budget:' + details.sheetId + ':' + target.id,
        label: chatLabel(target.name),
        category_id: target.id,
        sheet_id: details.sheetId,
        month: args.month,
        currency: workbook.currency,
        operation: details.operation || 'archived',
        ...(archive
          ? { archived_line_item_ids: details.lineItemIds || [] }
          : { planned: details.budget.planned })
      }
    };
  };
}

const lineFields = {
  category,
  name: textField('Name of the individual manual plan item.'),
  planned,
  currency,
  dueDate: textField('Optional due date in YYYY-MM-DD for that month, or empty to clear.', {
    minLength: 0
  }),
  account: textField('Asset or liability account ID or unique name. Empty clears the account.', {
    minLength: 0
  }),
  paymentMethod: textField('Payment method label only.', { minLength: 0 }),
  note: memo
};
const lineItemId = textField(
  'Exact manual line item ID from list_financial_actions for this month.'
);

function lineCommand(operation) {
  return (workbook, args, { services }) => {
    const { sheet, error } = targetSheet(workbook, args);
    if (error) return invalid(error);
    const items = sheet?.budgetLineItems || [];
    const create = operation === 'create';
    const edits = operation === 'update' || create;
    const matches = items.filter((item) => item.id === args.lineItemId);
    const existing = create ? null : matches[0];
    if (
      !create &&
      (matches.length !== 1 ||
        existing.recurringItemId ||
        existing.isRecurringBill ||
        existing.kind === 'subscription' ||
        (existing.isActive === false) !== (operation === 'restore'))
    )
      return invalid(
        'Choose one manual line item with the correct status. Manage recurring items via bill actions.'
      );
    const fields = Object.fromEntries(
      Object.keys(lineFields)
        .filter((k) => Object.hasOwn(args, k))
        .map((k) => [k, args[k]])
    );
    if (edits && !Object.keys(fields).length)
      return invalid('Specify the line item fields to update.');
    const target = args.category
      ? named(workbook.categories, args.category)
      : workbook.categories.find((c) => c.id === existing.categoryId);
    if (!target || (target.isActive === false && operation !== 'archive'))
      return invalid('Choose a unique budget category.');
    if (operation !== 'archive' && sheet?.budgets?.some((b) => b.categoryId === target.id))
      return invalid(
        'A category budget overrides manual items. Resolve that plan before adding an individual item.'
      );
    const account = args.account ? named(workbook.accounts, args.account) : null;
    if (
      args.account &&
      (!account ||
        account.isActive === false ||
        account.isSystem ||
        !['asset', 'liability'].includes(account.group))
    )
      return invalid('Choose an active personal account.');
    if (
      args.dueDate &&
      (normalizeDateKey(args.dueDate) !== args.dueDate ||
        !args.dueDate.startsWith(args.month + '-'))
    )
      return invalid('Use a valid due date within the month.');
    const code = (args.currency || existing?.currency || workbook.currency).toUpperCase();
    if (args.currency && existing && code !== existing.currency && args.planned === undefined)
      return invalid('Include the amount in the new currency.');
    if (operation !== 'archive' && !getConfiguredFxRate(workbook, code, workbook.currency))
      return invalid('Set the conversion rate for this currency first.');
    const id = existing?.id || services.createId?.('budget_line') || crypto.randomUUID();
    if (create && workbook.sheets.some((s) => s.budgetLineItems?.some((item) => item.id === id)))
      return invalid('The line item ID already exists.');
    const next = edits
      ? {
          ...existing,
          ...normalizeBudgetLineItem(
            {
              ...existing,
              ...fields,
              id,
              categoryId: target.id,
              currency: code,
              kind: 'manual',
              accountId: args.account === undefined ? existing?.accountId : account?.id || ''
            },
            items.length,
            workbook
          )
        }
      : { ...existing, isActive: operation === 'restore', kind: 'manual' };
    let sheets;
    if (sheet) {
      const nextItems = create
        ? [...items, next]
        : items.map((item) => (item === existing ? next : item));
      sheets = workbook.sheets.map((s) => (s === sheet ? { ...s, budgetLineItems: nextItems } : s));
    } else {
      const sheetId = services.createId?.('sheet') || crypto.randomUUID();
      if (workbook.sheets.some((s) => s.id === sheetId))
        return invalid('The sheet ID already exists.');
      sheets = [
        ...workbook.sheets,
        {
          id: sheetId,
          name: args.month,
          monthKey: args.month,
          monthIndex: Number(args.month.slice(5)) - 1,
          budgets: [],
          entries: [],
          budgetLineItems: [next]
        }
      ].sort((a, b) => sheetMonth(workbook, a).localeCompare(sheetMonth(workbook, b)));
    }
    return {
      ok: true,
      workbook: { ...workbook, sheets },
      summary: {
        id,
        month: args.month,
        label: chatLabel(next.name),
        category_id: target.id,
        planned: next.planned,
        currency: next.currency,
        operation
      }
    };
  };
}

export const budgetActions = {
  set_budget: {
    description:
      'Set one monthly category plan in the workbook currency. Use create or update when known.',
    parameters: shape(
      {
        ...period,
        category,
        planned,
        operation: choices('create', 'update', 'upsert'),
        currency,
        createdAt: textField('Date created YYYY-MM-DD.'),
        note: memo
      },
      ['month', 'category', 'planned', 'operation']
    ),
    run: budgetCommand(false)
  },
  archive_budget: {
    description:
      'Remove a monthly category plan and archive its active manual items. This keeps recurring commitments and actual purchases.',
    parameters: shape({ ...period, category }, ['month', 'category']),
    run: budgetCommand(true)
  },
  create_budget_item: {
    description:
      'Add a manual itemized monthly plan. Only use in a category with no direct category budget.',
    parameters: shape({ ...period, ...lineFields }, ['month', 'category', 'name', 'planned']),
    run: lineCommand('create')
  },
  update_budget_item: {
    description: 'Correct an existing manual budget item. Supply changed fields only.',
    parameters: shape({ ...period, lineItemId, ...lineFields }, ['month', 'lineItemId']),
    run: lineCommand('update')
  },
  archive_budget_item: {
    description: 'Archive a single manual budget item by ID. Other items stay active.',
    parameters: shape({ ...period, lineItemId }, ['month', 'lineItemId']),
    run: lineCommand('archive')
  },
  restore_budget_item: {
    description: 'Restore one archived manual item by ID. Include archived items in discovery.',
    parameters: shape({ ...period, lineItemId }, ['month', 'lineItemId']),
    run: lineCommand('restore')
  }
};

export function budgetDetails(workbook, names, context) {
  if (!names.some((name) => Object.hasOwn(budgetActions, name))) return {};
  const month = context.month || context.today?.slice(0, 7);
  const rows = [];
  for (const sheet of workbook.sheets || []) {
    const key = sheetMonth(workbook, sheet);
    if (month && key !== month) continue;
    const fields = (id) => ({
      month: key,
      sheet_id: sheet.id,
      category_id: id,
      category: chatLabel(workbook.categories.find((c) => c.id === id)?.name)
    });
    for (const budget of sheet.budgets || []) {
      const props = fields(budget.categoryId);
      rows.push({
        ...props,
        id: 'budget:' + sheet.id + ':' + budget.categoryId,
        name: props.category,
        planned: budget.planned,
        currency: workbook.currency,
        created_at: budget.createdAt,
        kind: 'category'
      });
    }
    for (const item of sheet.budgetLineItems || []) {
      if (item.recurringItemId || item.isRecurringBill || item.kind === 'subscription') continue;
      rows.push({
        ...fields(item.categoryId),
        id: item.id,
        name: chatLabel(item.name),
        planned: item.planned,
        currency: item.currency,
        due_date: item.dueDate,
        account_id: item.accountId,
        isActive: item.isActive,
        kind: 'manual_item'
      });
    }
  }
  return {
    budget_plans: page(
      rows,
      {
        ...context,
        include_archived: context.include_archived || names.includes('restore_budget_item')
      },
      ({ isActive, ...row }) => ({ ...row, archived: isActive === false })
    )
  };
}
