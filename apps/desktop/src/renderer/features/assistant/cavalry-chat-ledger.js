import { getCategoryUsageSummary } from '@cavalry/finance-core';
import { CATEGORY_ACTIONS, executeCategoryCommand } from '../categories/category-controller.js';
import {
  CATEGORY_ICONS,
  RULE_OPERATOR_OPTIONS,
  matchCategoryIcon
} from '../categories/category-options.js';
import { createSettingsController, SETTINGS_ACTIONS } from '../settings/settings-controller.js';
import { chatLabel } from './cavalry-chat-reads.js';
import { accountActions, accountDetails } from './cavalry-chat-accounts.js';
import {
  shape,
  textField,
  choices,
  memo,
  named,
  invalid,
  rejected,
  page
} from './cavalry-chat-plan-support.js';

const category = textField('Exact category ID or unique name.');
const categoryId = textField('Exact category ID from current workbook.');
const name = textField('New name.');
const rules = {
  type: 'array',
  maxItems: 100,
  items: shape(
    {
      field: choices('description'),
      operator: choices(...RULE_OPERATOR_OPTIONS.map((row) => row.value)),
      value: textField('Description text to match.')
    },
    ['value']
  )
};
const appearance = {
  color: textField('Hex color such as #499eee.'),
  icon: choices(...CATEGORY_ICONS),
  description: textField('Category description. Empty resets.', { minLength: 0, maxLength: 80 }),
  plannerBucketId: textField('Planner bucket ID. Empty unassigns.', { minLength: 0 })
};

function categoryCommand(type) {
  return (book, args, { services }) => {
    const create = type === CATEGORY_ACTIONS.CREATE;
    const current = create ? null : named(book.categories, args.categoryId || args.category);
    if (!create && (!current || (args.categoryId && current.id !== args.categoryId)))
      return invalid('Choose one exact category ID or a unique name.');
    if (
      (type === CATEGORY_ACTIONS.HIDE && current.isActive === false) ||
      (type === CATEGORY_ACTIONS.RESTORE && current.isActive !== false)
    )
      return invalid('Choose an active category to archive or a hidden one to restore.');
    if (args.plannerBucketId && !book.plannerBuckets?.some((b) => b.id === args.plannerBucketId))
      return invalid('Choose an existing planner bucket ID.');
    const payload = { ...args, categoryId: current?.id };
    delete payload.category;
    if (type === CATEGORY_ACTIONS.UPDATE && args.autoCategorizeRules) {
      const combined = [...(current.autoCategorizeRules || [])];
      for (const rule of args.autoCategorizeRules) {
        if (
          !combined.some(
            (r) =>
              (r.operator || 'contains') === (rule.operator || 'contains') &&
              r.value.trim().toLowerCase() === rule.value.trim().toLowerCase()
          )
        )
          combined.push(rule);
      }
      payload.autoCategorizeRules = combined;
    }
    if (args.rules) {
      payload.autoCategorizeRules = args.rules;
      delete payload.rules;
    }
    const result = executeCategoryCommand(book, { type, payload }, services);
    if (!result.ok && result.errors[0]?.code !== 'category.not_changed') return rejected(result);
    const id = current?.id || result.events[0]?.categoryId;
    const row = result.workbook.categories.find((c) => c.id === id);
    if (!row && type !== CATEGORY_ACTIONS.DELETE) return invalid('Could not verify the category.');
    return {
      ok: true,
      workbook: result.workbook,
      summary: {
        id,
        label: chatLabel(row?.name || current?.name),
        rule_count: row?.autoCategorizeRules?.length || 0,
        operation: result.events[0]?.type,
        linked_account_id: row?.linkedAccountId,
        warnings: result.warnings.map((w) => w.code)
      }
    };
  };
}

function assignIcons(book, args) {
  const changes = [];
  let workbook = book;
  for (const [index, row] of book.categories.entries()) {
    if (
      (row.isActive === false && args.scope !== 'all') ||
      (args.includeSystem === false && row.isSystem)
    )
      continue;
    const icon = matchCategoryIcon(row.name, row.type);
    if (icon === row.icon) continue;
    if (changes.length === 100)
      return invalid('The selection exceeds the limit of 100 icon changes.');
    const result = executeCategoryCommand(workbook, {
      type: CATEGORY_ACTIONS.UPDATE,
      payload: { categoryId: row.id, icon }
    });
    if (!result.ok) return rejected(result);
    const before = workbook;
    const categories = before.categories.slice();
    categories[index] = result.workbook.categories[index];
    workbook = { ...workbook, categories };
    changes.push({ before, after: workbook });
  }
  return {
    ok: true,
    workbook,
    changes,
    summary: { updated_count: changes.length, scope: args.scope }
  };
}

const categoryActions = {
  create_category: {
    description:
      'Create a category, including its linked posting account and optional planner bucket and matching rules.',
    parameters: shape(
      {
        name,
        type: choices('income', 'expense', 'debt', 'savings'),
        ...appearance,
        postingAccountName: textField('Optional posting account name.'),
        autoCategorizeRules: rules
      },
      ['name', 'type']
    ),
    run: categoryCommand(CATEGORY_ACTIONS.CREATE)
  },
  update_category: {
    description:
      'Edit the appearance, description or planner bucket and append new matching rules. For rule replacement use set_category_rules.',
    parameters: {
      ...shape({ category, ...appearance, autoCategorizeRules: { ...rules, minItems: 1 } }, [
        'category'
      ]),
      minProperties: 2
    },
    run: categoryCommand(CATEGORY_ACTIONS.UPDATE)
  },
  set_category_rules: {
    description:
      'Replace the full description rule list on an explicit request. An empty array removes all rules.',
    parameters: shape({ categoryId, rules }),
    run: categoryCommand(CATEGORY_ACTIONS.UPDATE)
  },
  rename_category: {
    description: 'Rename a category without reclassifying historical transactions.',
    parameters: shape({ category, name }),
    run: categoryCommand(CATEGORY_ACTIONS.RENAME)
  },
  archive_category: {
    description: 'Hide a category from new entries while preserving its history.',
    parameters: shape({ category }),
    run: categoryCommand(CATEGORY_ACTIONS.HIDE)
  },
  restore_category: {
    description: 'Restore an archived category to active use.',
    parameters: shape({ category }),
    run: categoryCommand(CATEGORY_ACTIONS.RESTORE)
  },
  delete_category: {
    description:
      'Delete an explicitly selected unused category by ID. Existing references block deletion.',
    parameters: shape({ categoryId }),
    run: categoryCommand(CATEGORY_ACTIONS.DELETE)
  },
  update_category_link: {
    description:
      'Rename a category’s posting account or create it if missing. Does not edit a personal bank account.',
    parameters: shape({
      categoryId,
      linkedAccountName: textField('New category posting account name.')
    }),
    run: categoryCommand(CATEGORY_ACTIONS.LINK)
  },
  replace_category_link: {
    description:
      'Replace a category’s linked posting account. The old posting account is archived if used, removed otherwise.',
    parameters: shape({ categoryId }),
    run: categoryCommand(CATEGORY_ACTIONS.REPLACE_LINK)
  },
  auto_assign_category_icons: {
    description:
      'Replace category icons by name and type, including custom icons. Use active unless the request includes hidden categories.',
    parameters: shape({ scope: choices('active', 'all'), includeSystem: { type: 'boolean' } }, [
      'scope'
    ]),
    run: assignIcons
  }
};

const partyFields = {
  name,
  kind: choices('employer', 'family', 'client', 'merchant', 'biller', 'other'),
  note: memo
};
const counterpartyId = textField('Exact counterparty ID.');
function partyCommand(operation) {
  return (book, args, { services }) => {
    const create = operation === 'create';
    const current = book.counterparties?.find((row) => row.id === args.counterpartyId);
    if (!create && (!current || (current.isActive === false) !== (operation === 'restore')))
      return invalid('Choose a counterparty with the right status.');
    let next;
    if (create || operation === 'archive') {
      const type = create ? SETTINGS_ACTIONS.addCounterparty : SETTINGS_ACTIONS.archiveCounterparty;
      const result = createSettingsController(services).handleAction(book, { type, payload: args });
      if (!result.ok) return rejected(result);
      next = result.workbook;
    } else {
      const target = { ...current, isActive: true };
      if (args.name) target.name = args.name.trim();
      if (args.kind) target.kind = args.kind;
      if ('note' in args) target.note = args.note.trim();
      if (
        book.counterparties.some(
          (row) =>
            row !== current &&
            row.isActive !== false &&
            row.name.trim().toLowerCase() === target.name.toLowerCase()
        )
      )
        return invalid('Another active counterparty already has this name.');
      next = {
        ...book,
        counterparties: book.counterparties.map((c) => (c === current ? target : c))
      };
    }
    const party = create
      ? next.counterparties.at(-1)
      : next.counterparties.find((c) => c.id === current.id);
    if (!party?.id || next.counterparties.filter((c) => c.id === party.id).length !== 1)
      return invalid('Could not verify counterparty.');
    return {
      ok: true,
      workbook: next,
      summary: { id: party.id, label: chatLabel(party.name), kind: party.kind, operation }
    };
  };
}
const partyActions = {
  create_counterparty: {
    description: 'Add a named person, employer, merchant or biller.',
    parameters: shape(partyFields, ['name']),
    run: partyCommand('create')
  },
  update_counterparty: {
    description: 'Edit a counterparty name, kind or memo without replacing the ID.',
    parameters: {
      ...shape({ counterpartyId, ...partyFields }, ['counterpartyId']),
      minProperties: 2
    },
    run: partyCommand('update')
  },
  archive_counterparty: {
    description: 'Archive one counterparty while retaining past transactions.',
    parameters: shape({ counterpartyId }),
    run: partyCommand('archive')
  },
  restore_counterparty: {
    description: 'Restore one archived counterparty.',
    parameters: shape({ counterpartyId }),
    run: partyCommand('restore')
  }
};

export const ledgerActions = { ...accountActions, ...categoryActions, ...partyActions };
export function ledgerDetails(book, names, context) {
  const details = accountDetails(book, names, context);
  if (names.some((name) => Object.hasOwn(categoryActions, name))) {
    const accounts = new Map(book.accounts.map((a) => [a.id, a.name]));
    details.planner_buckets = (book.plannerBuckets || []).map(({ id, name }) => ({
      id,
      name: chatLabel(name)
    }));
    details.category_details = page(
      book.categories,
      {
        ...context,
        include_archived: context.include_archived || names.includes('restore_category')
      },
      (item) => ({
        id: item.id,
        name: chatLabel(item.name),
        type: item.type,
        archived: item.isActive === false,
        protected: item.isSystem === true,
        color: item.color,
        icon: item.icon,
        description: chatLabel(item.description),
        planner_bucket_id: item.plannerBucketId,
        linked_account_id: item.linkedAccountId,
        linked_account_name: chatLabel(accounts.get(item.linkedAccountId)),
        ...(names.includes('delete_category')
          ? { used: getCategoryUsageSummary(book, item.id).hasReferences }
          : {}),
        ...(names.includes('set_category_rules')
          ? {
              rules: (item.autoCategorizeRules || []).map((r) => ({
                operator: r.operator,
                value: chatLabel(r.value)
              }))
            }
          : {})
      })
    );
  }
  if (names.some((name) => Object.hasOwn(partyActions, name))) {
    details.counterparties = page(
      book.counterparties || [],
      {
        ...context,
        include_archived: context.include_archived || names.includes('restore_counterparty')
      },
      (item) => ({
        id: item.id,
        name: chatLabel(item.name),
        kind: item.kind,
        archived: item.isActive === false
      })
    );
  }
  return details;
}
