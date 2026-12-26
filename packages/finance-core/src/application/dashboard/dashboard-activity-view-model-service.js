import {
  getAccountBalanceSnapshotAsOf,
  getAssetLiabilityTotalsAsOf,
  isNaturalDebitGroup
} from '../../domain/ledger/balances.js';
import { getTransactionCategoryAllocations } from '../../domain/ledger/category-splits.js';
import { createTransactionContributionReader } from '../../domain/ledger/transaction-contributions.js';
import { normalizeDateKey, roundMoney } from '../../domain/money.js';
import { getReportTransactions } from '../reports/reporting-service.js';
import { asArray, asString } from './dashboard-view-model-helpers.js';

// In early January, the week shown on the dashboard can start in the previous year.
function activityStart(asOfDate) {
  const monday = new Date(asOfDate + 'T00:00:00Z');
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const weekStart = monday.toISOString().slice(0, 10);
  const yearStart = asOfDate.slice(0, 4) + '-01-01';
  return weekStart < yearStart ? weekStart : yearStart;
}

function balanceAccounts(workbook, asOfDate) {
  const snapshot = getAccountBalanceSnapshotAsOf(workbook, asOfDate);
  const mismatched = new Set(snapshot.currencyIntegrityAccountIds);
  return asArray(workbook?.accounts)
    .filter((account) => account.group === 'asset' || account.group === 'liability')
    .map((account) => ({
      id: account.id,
      name: asString(account.name),
      type: asString(account.subtype),
      group: account.group,
      currency: snapshot.displayCurrency[account.id],
      balance: snapshot.display[account.id],
      baseBalance: snapshot.trustedBase[account.id],
      archived: account.isActive === false,
      system: account.isSystem === true,
      hasCurrencyMismatch: mismatched.has(account.id)
    }));
}

// Walk back from the actual cutoff snapshot so earlier years are carried forward.
// Collapse multiple postings to one account into a single change per transaction.
function transactionLegs(transaction, accounts, balances) {
  const changes = new Map();
  for (const line of asArray(transaction.lines)) {
    const account = accounts.get(line?.accountId);
    if (!account) continue;
    const increase = isNaturalDebitGroup(account.group) ? 'debit' : 'credit';
    // Accounts falls back to historical base values for mixed-currency postings.
    const amount = Number(account.hasCurrencyMismatch ? line.baseAmount : line.amount) || 0;
    const delta = line.direction === increase ? amount : -amount;
    changes.set(account.id, roundMoney((changes.get(account.id) || 0) + delta));
  }
  return Array.from(changes, ([accountId, change]) => {
    const balanceAfter = balances.get(accountId);
    balances.set(accountId, roundMoney(balanceAfter - change));
    return { accountId, change, balanceAfter };
  });
}

export function buildDashboardActivityViewModel(workbook, { asOfDate } = {}) {
  const end = normalizeDateKey(asOfDate);
  if (!end) throw new TypeError('Dashboard activity requires an ISO asOfDate.');
  const accounts = balanceAccounts(workbook, end);
  const accountById = new Map(accounts.map((account) => [account.id, account]));
  const balances = new Map(accounts.map((account) => [account.id, account.balance]));
  const totals = getAssetLiabilityTotalsAsOf(workbook, end);
  const categories = new Map(
    asArray(workbook?.categories).map((category) => [category.id, asString(category.name)])
  );
  const readContribution = createTransactionContributionReader(workbook);
  let unresolvedCount = 0;
  const transactions = getReportTransactions(workbook, { start: activityStart(end), end })
    // A stable chronological sort preserves ledger order on the same date, as in Accounts.
    .sort((a, b) => asString(a.date).localeCompare(asString(b.date)))
    .reverse()
    .map((transaction) => {
      const contribution = readContribution(transaction);
      if (!contribution.resolved) unresolvedCount++;
      const expense = contribution.metrics.expense;
      const spending = expense
        ? getTransactionCategoryAllocations(transaction, expense).map(
            ({ categoryId, baseAmount }) => ({
              id: categoryId,
              name: categories.get(categoryId) || 'Uncategorized',
              amount: baseAmount
            })
          )
        : [];
      return {
        id: contribution.transactionId,
        date: normalizeDateKey(transaction.date),
        description: asString(transaction.description) || 'Untitled transaction',
        kind: asString(transaction.template) || contribution.eventKind,
        eventKind: contribution.eventKind,
        category: spending.length
          ? spending.map((allocation) => allocation.name).join(' · ')
          : categories.get(transaction.categoryId) || '',
        cashFlow: contribution.resolved ? contribution.metrics.cashFlow : 0,
        spending,
        legs: transactionLegs(transaction, accountById, balances),
        amount: contribution.nativeAmount,
        currency: contribution.nativeCurrency
      };
    });

  return {
    currency: asString(workbook?.currency).toUpperCase() || 'PHP',
    asOfDate: end,
    transactions,
    accounts,
    totalAssets: totals.assets,
    totalLiabilities: totals.liabilities,
    netWorth: totals.netWorth,
    unresolvedCount
  };
}
