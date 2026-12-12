import { getTransactionCategoryAllocations } from '../../domain/ledger/category-splits.js';
import { normalizeDateKey, roundMoney } from '../../domain/money.js';
import {
  addCashMovement,
  createTransactionContributionReader
} from '../../domain/ledger/transaction-contributions.js';
import {
  getAssetLiabilityTotalsAsOf,
  getLedgerHistoricalBalancesAsOf
} from '../../domain/ledger/balances.js';

function asString(value) {
  return String(value == null ? '' : value).trim();
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function textKey(value) {
  return asString(value).toLowerCase().replace(/\s+/g, ' ');
}

function baseCurrency(workbook) {
  return asString(workbook && workbook.currency).toUpperCase() || 'PHP';
}

export function getReportTransactionDate(transaction) {
  return (
    normalizeDateKey(transaction && transaction.date) || asString(transaction && transaction.date)
  );
}

export function getReportMonthKey(transaction) {
  const date = asString(transaction && transaction.date);
  return date ? normalizeDateKey(date).slice(0, 7) : asString(transaction && transaction.monthKey);
}

function categoryMap(workbook) {
  return new Map(
    asArray(workbook && workbook.categories).map((category) => [
      asString(category && category.id),
      category
    ])
  );
}

function accountMap(workbook) {
  return new Map(
    asArray(workbook && workbook.accounts).map((account) => [
      asString(account && account.id),
      account
    ])
  );
}

export function getReportTransactions(workbook, options = {}) {
  const transactions = asArray(workbook?.transactions);
  const startMonth = asString(options.startMonth);
  const endMonth = asString(options.endMonth);
  const start = normalizeDateKey(options.start || options.startDate);
  const end = normalizeDateKey(options.end || options.endDate);
  if (!start && !end && !startMonth && !endMonth) return transactions.slice();
  return transactions.filter((transaction) => {
    // Legacy month-only records are valid for monthly reports but have no exact date.
    if (startMonth || endMonth) {
      const monthKey = getReportMonthKey(transaction);
      if (!monthKey || (startMonth && monthKey < startMonth) || (endMonth && monthKey > endMonth))
        return false;
    }
    if (!start && !end) return true;
    const date = normalizeDateKey(transaction?.date);
    return !!date && (!start || date >= start) && (!end || date <= end);
  });
}

function makeCashFlowBucket(monthKey = '') {
  return {
    monthKey,
    inflow: 0,
    income: 0,
    expense: 0,
    savings: 0,
    debt: 0,
    outflow: 0,
    net: 0,
    transactionCount: 0,
    transferCount: 0
  };
}

function addFlowAmount(bucket, contribution) {
  if (contribution.eventKind === 'transfer') bucket.transferCount += 1;
  if (!contribution.resolved) return;
  const kind = contribution.flowKind;
  const amount = contribution.signedBaseAmount;
  if (kind === 'inflow') {
    bucket.income = roundMoney(bucket.income + amount);
    bucket.transactionCount += 1;
  } else if (kind === 'expense') {
    bucket.expense = roundMoney(bucket.expense + amount);
    bucket.transactionCount += 1;
  } else if (kind === 'savings') {
    bucket.savings = roundMoney(bucket.savings + amount);
    bucket.transactionCount += 1;
  } else if (kind === 'debt') {
    bucket.debt = roundMoney(bucket.debt + amount);
    bucket.transactionCount += 1;
  }
  addCashMovement(bucket, contribution);
  if (kind === 'transfer' && contribution.metrics.cashFlow !== 0) bucket.transactionCount += 1;
}

function collectReportLimitations(workbook, transactions) {
  const categories = categoryMap(workbook);
  const accounts = accountMap(workbook);
  const limitations = [];
  if (
    transactions.some(
      (transaction) =>
        asString(transaction && transaction.originalCurrency).toUpperCase() &&
        asString(transaction && transaction.originalCurrency).toUpperCase() !==
          baseCurrency(workbook)
    )
  ) {
    limitations.push('multi_currency_base_amounts');
  }
  if (
    transactions.some((transaction) =>
      getTransactionCategoryAllocations(transaction).some(
        ({ categoryId }) =>
          categoryId !== '__uncategorized' && !categories.has(asString(categoryId))
      )
    )
  ) {
    limitations.push('missing_category_references');
  }
  if (
    transactions.some((transaction) =>
      asArray(transaction && transaction.lines).some(
        (line) => line && line.accountId && !accounts.has(asString(line.accountId))
      )
    )
  ) {
    limitations.push('missing_account_references');
  }
  return limitations;
}

export function buildMonthlyCashFlowReport(workbook, options = {}) {
  const transactions = getReportTransactions(workbook, options);
  const months = new Map();
  const summary = makeCashFlowBucket('');
  const readContribution = createTransactionContributionReader(workbook);
  transactions.forEach((transaction) => {
    const contribution = readContribution(transaction);
    const monthKey = getReportMonthKey(transaction) || 'unknown';
    if (!months.has(monthKey)) {
      months.set(monthKey, makeCashFlowBucket(monthKey));
    }
    addFlowAmount(months.get(monthKey), contribution);
    addFlowAmount(summary, contribution);
  });
  return {
    currency: baseCurrency(workbook),
    start: normalizeDateKey(options.start || options.startDate),
    end: normalizeDateKey(options.end || options.endDate),
    months: Array.from(months.values()).sort((a, b) => a.monthKey.localeCompare(b.monthKey)),
    summary,
    limitations: collectReportLimitations(workbook, transactions)
  };
}

function makeCategoryRow(categoryId, category, amount, transaction) {
  const missing = !!(categoryId && !category);
  return {
    categoryId: categoryId || '__uncategorized',
    categoryName: category ? category.name : categoryId ? 'Missing category' : 'Uncategorized',
    categoryType: category ? category.type : 'expense',
    isArchived: category ? category.isActive === false : false,
    isMissing: missing,
    total: amount,
    transactionCount: 0,
    firstDate: getReportTransactionDate(transaction),
    lastDate: getReportTransactionDate(transaction)
  };
}

export function buildCategorySpendingReport(workbook, options = {}) {
  const categories = categoryMap(workbook);
  const rows = new Map();
  const transactions = getReportTransactions(workbook, options);
  let total = 0;
  let transferCount = 0;
  let transactionCount = 0;
  const readContribution = createTransactionContributionReader(workbook);
  transactions.forEach((transaction) => {
    const contribution = readContribution(transaction);
    if (contribution.eventKind === 'transfer') {
      transferCount += 1;
      return;
    }
    if (!contribution.resolved || contribution.flowKind !== 'expense') {
      return;
    }
    let included = false;
    for (const allocation of getTransactionCategoryAllocations(
      transaction,
      contribution.metrics.expense
    )) {
      const rowKey = allocation.categoryId;
      const categoryId = rowKey === '__uncategorized' ? '' : rowKey;
      const category = categories.get(categoryId);
      if (!category && options.includeMissingCategories === false) continue;
      const current = rows.get(rowKey) || makeCategoryRow(categoryId, category, 0, transaction);
      current.total = roundMoney(current.total + allocation.baseAmount);
      current.transactionCount += 1;
      const date = getReportTransactionDate(transaction);
      if (!current.firstDate || date < current.firstDate) current.firstDate = date;
      if (!current.lastDate || date > current.lastDate) current.lastDate = date;
      rows.set(rowKey, current);
      total = roundMoney(total + allocation.baseAmount);
      included = true;
    }
    if (included) transactionCount += 1;
  });
  return {
    currency: baseCurrency(workbook),
    total,
    transactionCount,
    transferCount,
    rows: Array.from(rows.values()).sort(
      (a, b) => b.total - a.total || a.categoryName.localeCompare(b.categoryName)
    ),
    limitations: collectReportLimitations(workbook, transactions)
  };
}

export function buildIncomeExpenseBreakdown(workbook, options = {}) {
  const { currency, summary, limitations } = buildMonthlyCashFlowReport(workbook, options);
  const { income, inflow, expense, savings, debt, outflow, net, transferCount } = summary;
  return {
    currency,
    income,
    inflow,
    expense,
    savings,
    debt,
    outflow,
    net,
    transferCount,
    limitations
  };
}

export function buildTopDescriptionReport(workbook, options = {}) {
  const groups = new Map();
  const transactions = getReportTransactions(workbook, options);
  const readContribution = createTransactionContributionReader(workbook);
  transactions.forEach((transaction) => {
    const contribution = readContribution(transaction);
    const kind = contribution.flowKind;
    if (!contribution.resolved || contribution.eventKind === 'transfer') {
      return;
    }
    const key = textKey(transaction && transaction.description) || 'uncategorized';
    const amount =
      contribution.eventKind === 'merchant_refund'
        ? contribution.signedBaseAmount
        : contribution.baseAmount;
    const current = groups.get(key) || {
      description: asString(transaction && transaction.description) || 'Unlabeled transaction',
      kind,
      total: 0,
      transactionCount: 0,
      firstDate: getReportTransactionDate(transaction),
      lastDate: getReportTransactionDate(transaction)
    };
    current.total = roundMoney(current.total + amount);
    current.transactionCount += 1;
    current.firstDate =
      current.firstDate && current.firstDate < getReportTransactionDate(transaction)
        ? current.firstDate
        : getReportTransactionDate(transaction);
    current.lastDate =
      current.lastDate && current.lastDate > getReportTransactionDate(transaction)
        ? current.lastDate
        : getReportTransactionDate(transaction);
    groups.set(key, current);
  });
  return {
    currency: baseCurrency(workbook),
    rows: Array.from(groups.values()).sort(
      (a, b) => b.total - a.total || a.description.localeCompare(b.description)
    ),
    limitations: collectReportLimitations(workbook, transactions)
  };
}

export function buildAccountBalanceSummary(workbook, options = {}) {
  const cutoff = normalizeDateKey(options.asOfDate);
  const balances = getLedgerHistoricalBalancesAsOf(workbook || {}, cutoff);
  const totals = getAssetLiabilityTotalsAsOf(workbook || {}, cutoff);
  const accounts = asArray(workbook && workbook.accounts).map((account) => ({
    accountId: asString(account && account.id),
    accountName: asString(account && account.name),
    group: asString(account && account.group),
    currency: asString(account && account.currency).toUpperCase() || baseCurrency(workbook),
    isArchived: account && account.isActive === false,
    balance: roundMoney(balances[asString(account && account.id)] || 0)
  }));
  const accountIds = new Set(accounts.map((account) => account.accountId));
  const missingAccountIds = Array.from(
    new Set(
      getReportTransactions(workbook, { end: cutoff }).flatMap((transaction) => {
        return asArray(transaction && transaction.lines)
          .map((line) => asString(line && line.accountId))
          .filter((id) => id && !accountIds.has(id));
      })
    )
  ).sort();
  return {
    currency: baseCurrency(workbook),
    assets: totals.assets,
    liabilities: totals.liabilities,
    netWorth: totals.netWorth,
    accounts: accounts.sort(
      (a, b) => a.group.localeCompare(b.group) || a.accountName.localeCompare(b.accountName)
    ),
    missingAccountIds,
    limitations: missingAccountIds.length ? ['missing_account_references'] : []
  };
}
