import { createTransactionContributionReader } from '../../domain/ledger/transaction-contributions.js';
import { getTransactionCategoryAllocations } from '../../domain/ledger/category-splits.js';
import { roundMoney } from '../../domain/money.js';
import { getLedgerTransactionTemplateConfig } from '../../domain/ledger/transactions.js';

function asString(value) {
  return String(value == null ? '' : value).trim();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function getAllowedTypes(options = {}) {
  if (Array.isArray(options.categoryTypes)) {
    return options.categoryTypes.map(asString).filter(Boolean);
  }
  return getLedgerTransactionTemplateConfig(options.template || 'expense_paid').categoryTypes || [];
}

function sortCategoriesForSelector(categories) {
  return categories
    .slice()
    .sort((a, b) => asString(a && a.name).localeCompare(asString(b && b.name)));
}

function sortCategoriesForRoute(categories) {
  return categories.slice().sort((a, b) => {
    if ((a.isActive === false) !== (b.isActive === false)) {
      return a.isActive === false ? 1 : -1;
    }
    if (a.type !== b.type) {
      return asString(a && a.type).localeCompare(asString(b && b.type));
    }
    return asString(a && a.name).localeCompare(asString(b && b.name));
  });
}

function toCategoryOption(category, options = {}) {
  const categoryId = asString(category && category.id);
  const categoryName = asString(category && category.name);
  const categoryType = asString(category && category.type);
  const labelMode = asString(options.labelMode || 'selector');
  return {
    categoryId,
    value: categoryId,
    label: labelMode === 'name' ? categoryName : categoryName + ' • ' + categoryType,
    name: categoryName,
    type: categoryType,
    currency: asString(category && category.currency).toUpperCase(),
    icon: asString(category && category.icon),
    color: asString(category && category.color),
    description: asString(category && category.description),
    linkedAccountId: asString(category && category.linkedAccountId),
    plannerBucketId: asString(category && category.plannerBucketId),
    isArchived: category && category.isActive === false,
    selected: asString(options.selectedValue) === categoryId
  };
}

export function getCategoryViewItems(workbook, options = {}) {
  const mode = asString(options.mode || 'selector');
  const allowedTypes = mode === 'selector' ? getAllowedTypes(options) : [];
  if (mode === 'selector' && !allowedTypes.length) {
    return [];
  }
  const categories = asArray(workbook && workbook.categories).filter((category) => {
    if (options.includeHidden !== true && category.isActive === false) {
      return false;
    }
    if (allowedTypes.length && allowedTypes.indexOf(category.type) < 0) {
      return false;
    }
    return true;
  });
  return mode === 'route'
    ? sortCategoriesForRoute(categories)
    : sortCategoriesForSelector(categories);
}

export function buildCategorySelectorOptions(workbook, options = {}) {
  return getCategoryViewItems(workbook, Object.assign({}, options, { mode: 'selector' })).map(
    (category) => toCategoryOption(category, options)
  );
}

export function buildCategoryRouteViewModel(workbook, options = {}) {
  const categories = getCategoryViewItems(workbook, Object.assign({}, options, { mode: 'route' }));
  return {
    categoryCount: categories.length,
    hiddenCount: asArray(workbook && workbook.categories).filter(
      (category) => category.isActive === false
    ).length,
    categories: categories.map((category) => {
      return toCategoryOption(category, Object.assign({}, options, { labelMode: 'name' }));
    })
  };
}

// Keep the denominator independent of search and archive visibility. Splits
// and refunds use the same signed base-currency contributions as the plan.
export function buildCategoryActivity(workbook, { rangeStart, rangeEnd } = {}) {
  const categories = asArray(workbook?.categories);
  const byId = new Map(categories.map((category) => [category.id, category]));
  const reader = createTransactionContributionReader(workbook);
  const values = new Map();
  const labels = {
    expense: 'spending',
    income: 'income',
    savings: 'savings',
    debt: 'debt payments'
  };
  const totals = { expense: 0, income: 0, savings: 0, debt: 0 };
  const volumes = { ...totals };
  const credits = new Set();
  let unverifiedCount = 0;
  for (const transaction of asArray(workbook?.transactions)) {
    const date = asString(transaction?.date);
    if ((rangeStart && date && date < rangeStart) || (rangeEnd && date && date > rangeEnd))
      continue;
    const type = transaction?.categorySplits?.length
      ? 'expense'
      : byId.get(transaction?.categoryId)?.type;
    if (!Object.hasOwn(totals, type)) continue;
    const { metrics, resolved } = reader(transaction);
    if (!resolved) {
      unverifiedCount += 1;
      continue;
    }
    const amount = type === 'expense' ? metrics.categoryBudget : metrics[type];
    for (const share of getTransactionCategoryAllocations(transaction, amount)) {
      if (byId.has(share.categoryId)) {
        values.set(
          share.categoryId,
          roundMoney((values.get(share.categoryId) || 0) + share.baseAmount)
        );
      }
    }
  }
  for (const { id, type } of categories) {
    if (!Object.hasOwn(totals, type)) continue;
    const value = values.get(id) || 0;
    totals[type] = roundMoney(totals[type] + value);
    volumes[type] = roundMoney(volumes[type] + Math.abs(value));
    if (value < 0) credits.add(type);
  }
  const rows = categories.map(({ id, type }) => {
    const spent = values.get(id) || 0;
    const amountTone =
      spent === 0 ? 'neutral' : (type === 'expense' ? spent < 0 : spent > 0) ? 'good' : 'bad';
    const activityLabel =
      type === 'income'
        ? 'Received'
        : type === 'savings'
          ? 'Saved'
          : type === 'debt'
            ? 'Paid down'
            : spent < 0
              ? 'Refunded'
              : 'Spent';
    const percent = volumes[type] ? Math.round((Math.abs(spent) / volumes[type]) * 1000) / 10 : 0;
    // Net credits have a magnitude but cannot be a share of net spending.
    const shareLabel = credits.has(type) ? type + ' activity' : labels[type] || 'activity';
    return { id, spent, percent, shareLabel, amountTone, activityLabel };
  });
  return {
    rows,
    unverifiedCount,
    totals: { ...totals, outgoing: roundMoney(totals.expense + totals.savings + totals.debt) }
  };
}
