// Public projections for the local Cavalry plugin. Only the dedicated exact-record
// lookup can include a memo. Never return entire records or raw view models.
import {
  buildBudgetSummary,
  buildCategorySpendingReport,
  buildMonthlyCashFlowReport,
  createTransactionContributionReader,
  getAccountBalanceSnapshotAsOf,
  getAssetLiabilityTotalsAsOf,
  getConfiguredFxRate,
  getReportTransactions,
  getTransactionCategoryAllocations,
  isNaturalDebitGroup,
  normalizeDateKey,
  roundMoney,
  TRANSACTION_EVENT_KINDS
} from '@cavalry/finance-core';
import { getRecurringItemForMonth } from '@cavalry/finance-core/application/recurring/recurring-schedule.js';
import { monthRows } from './cavalry-chat-occurrences.js';

const FIELDS = {
  get_workbook_context: ['as_of_date', 'include_archived', 'offset'],
  read_record_memo: ['kind', 'recordId', 'month'],
  analyze_spending: ['start_date', 'end_date'],
  find_transactions: [
    'start_date',
    'end_date',
    'account_id',
    'category_id',
    'transaction_id',
    'split',
    'linked',
    'recurring_item_id',
    'amount',
    'currency',
    'kind',
    'query',
    'limit',
    'offset'
  ]
};

function error(code, message) {
  return { ok: false, error: { code, message } };
}

function label(value) {
  return typeof value === 'string'
    ? value
        .replace(/\d(?:[\s-]?\d){7,}/g, '••••')
        .trim()
        .slice(0, 120)
    : '';
}

export { label as chatLabel };

// When no counterparty exists, the chat composer stores a single generated
// payee line at the end of the memo. Ledger search only exposes that line.
// Older chat postings used the shorter prefix. A manually entered "Payee:"
// in a non-chat transaction is private text.
export function chatPayeeSuffix(tx) {
  if (tx?.counterpartyId || typeof tx?.note !== 'string') return null;
  const match = /(?:^|\n)(Cavalry payee|Payee): ([^\r\n]{1,256})$/.exec(tx.note);
  if (!match) return null;
  if (match[1] === 'Payee' && !['advisor', 'chat_receipt', 'chat_statement'].includes(tx.source))
    return null;
  return { name: match[2], start: match.index };
}

function iso(value) {
  return typeof value === 'string' && value !== '' && value === normalizeDateKey(value);
}

function recordMemo(workbook, { kind, recordId, month }, today) {
  if (
    typeof recordId !== 'string' ||
    !recordId.trim() ||
    recordId.length > 512 ||
    (month !== undefined &&
      (!['bill', 'budget', 'budget_item'].includes(kind) ||
        typeof month !== 'string' ||
        !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month)))
  )
    return error('invalid_arguments', 'Choose one record by exact ID and a valid month if needed.');

  let records;
  switch (kind) {
    case 'transaction':
      records = workbook.transactions;
      break;
    case 'account':
      records = workbook.accounts.filter((a) => ['asset', 'liability'].includes(a.group));
      break;
    case 'counterparty':
      records = workbook.counterparties || [];
      break;
    case 'bill':
      records = workbook.recurringItems || [];
      break;
    case 'budget':
    case 'budget_item':
      records = (workbook.sheets || []).flatMap((sheet) => {
        const period =
          sheet.monthKey || workbook.year + '-' + String(sheet.monthIndex + 1).padStart(2, '0');
        if (month && period !== month) return [];
        if (kind === 'budget_item')
          return (sheet.budgetLineItems || []).filter(
            (item) => !item.recurringItemId && !item.isRecurringBill && item.kind !== 'subscription'
          );
        return (sheet.budgets || []).map((b) => ({
          id: 'budget:' + sheet.id + ':' + b.categoryId,
          note: b.note
        }));
      });
      break;
    default:
      return error('invalid_arguments', 'Choose a supported record kind.');
  }
  const matches = records.filter((record) => record.id === recordId);
  if (matches.length !== 1)
    return error('record_unavailable', 'Choose a single record from a fresh lookup.');
  const record =
    kind === 'bill' ? getRecurringItemForMonth(matches[0], month || today.slice(0, 7)) : matches[0];
  const suffix = kind === 'transaction' ? chatPayeeSuffix(record) : null;
  const original = typeof record.note === 'string' ? record.note.slice(0, suffix?.start) : '';
  const masked = original.replace(/\d(?:[\s-]?\d){7,}/g, '••••');
  return {
    kind,
    recordId,
    ...(kind === 'bill' ? { month: month || today.slice(0, 7) } : {}),
    memo: masked.slice(0, 2000),
    masked: masked !== original,
    truncated: masked.length > 2000
  };
}

function monthIndex(date) {
  return Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
}

function monthKey(index) {
  return (
    String(Math.floor(index / 12)).padStart(4, '0') +
    '-' +
    String((index % 12) + 1).padStart(2, '0')
  );
}

function monthEnd(month, offset = 0) {
  const date = new Date(month + '-01T00:00:00Z');
  date.setUTCMonth(date.getUTCMonth() + offset + 1, 0);
  return date.toISOString().slice(0, 10);
}

// The Accounts cards use all asset and liability balances through the cutoff.
// The active-only switch filters rows, including the count, but never the totals.
function positionAsOf(workbook, date, warnings) {
  const balances = getAccountBalanceSnapshotAsOf(workbook, date);
  const position = getAssetLiabilityTotalsAsOf(workbook, date);
  const all = workbook.accounts.filter((a) => ['asset', 'liability'].includes(a.group));
  const active = all.filter((a) => a.isActive !== false);
  if (all.some((a) => a.isActive === false && balances.trustedBase[a.id]))
    warnings.add('totals_include_archived_balances');
  if (balances.currencyIntegrityAccountIds.length)
    warnings.add('mixed_or_mismatched_account_currencies');
  for (const account of all) {
    if (!balances.native[account.id] || balances.currencyIntegrityAccountIds.includes(account.id))
      continue;
    const currency = balances.displayCurrency[account.id];
    if (currency === workbook.currency) continue;
    warnings.add(
      getConfiguredFxRate(workbook, currency, workbook.currency)
        ? 'balances_use_configured_fx_rates'
        : 'historical_base_balance_used_for_missing_fx_rate'
    );
  }
  return {
    all,
    active,
    balances,
    totals: {
      assets: position.assets,
      liabilities: position.liabilities,
      net_worth: position.netWorth
    }
  };
}

function context(workbook, args, today) {
  const { as_of_date: date = today, include_archived: archived = false, offset = 0 } = args;
  if (!Number.isSafeInteger(offset) || offset < 0)
    return error('invalid_arguments', 'Use a nonnegative offset.');
  if (typeof archived !== 'boolean')
    return error('invalid_arguments', 'Use a boolean for include_archived.');
  const warnings = new Set();
  if (date > today) warnings.add('range_includes_future_dates');
  const { all, active, balances, totals } = positionAsOf(workbook, date, warnings);
  const accounts = archived ? all : active;
  const categories = workbook.categories.filter((c) => archived || c.isActive !== false);
  // The Accounts list checks currency integrity against the entire ledger even
  // when showing a past balance, then falls back to the historical base amount.
  let historical = false;
  for (const tx of workbook.transactions) {
    const key = normalizeDateKey(tx.date);
    if (!key) warnings.add('undated_records_excluded');
    if (!key || key > date) historical = true;
  }
  const mismatched = new Set(
    (historical ? getAccountBalanceSnapshotAsOf(workbook) : balances).currencyIntegrityAccountIds
  );
  if (mismatched.size) warnings.add('mixed_or_mismatched_account_currencies');
  return {
    as_of: date,
    workbook_name: label(workbook.name),
    next_offset: Math.max(accounts.length, categories.length) > offset + 100 ? offset + 100 : null,
    active_accounts: active.length,
    archived_accounts: all.length - active.length,
    accounts: accounts
      .slice(offset, offset + 100)
      .map(({ id, name, group, currency, isActive, isSystem }) => ({
        id,
        name: label(name),
        group,
        currency: mismatched.has(id) ? workbook.currency : balances.displayCurrency[id],
        balance: mismatched.has(id) ? balances.historical[id] : balances.display[id],
        base_balance: balances.trustedBase[id],
        ...(isActive === false ? { archived: true } : {}),
        ...(isSystem ? { system: true } : {}),
        ...(mismatched.has(id) ? { currency_mismatch: true, configured_currency: currency } : {})
      })),
    omitted_accounts: Math.max(0, accounts.length - offset - 100),
    categories: categories.slice(offset, offset + 100).map(({ id, name, type, isActive }) => ({
      id,
      name: label(name),
      type,
      ...(isActive === false ? { archived: true } : {})
    })),
    omitted_categories: Math.max(0, categories.length - offset - 100),
    all_account_totals: totals,
    warnings: [...warnings]
  };
}

function accountMovement(line, account, currency) {
  const increasesBalance = isNaturalDebitGroup(account.group)
    ? line.direction === 'debit'
    : line.direction === 'credit';
  return {
    id: line.accountId,
    direction: line.direction,
    amount: line.amount,
    balance_change:
      line.amount != null && Number.isFinite(Number(line.amount))
        ? roundMoney(increasesBalance ? line.amount : -line.amount)
        : null,
    currency: line.currency || account.currency || currency
  };
}

function findTransactions(workbook, args, today) {
  const { account_id, category_id, query = '', limit = 25, offset = 0 } = args;
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    return error('invalid_arguments', 'Use a limit of 1–100 and a nonnegative integer offset.');
  }
  if (typeof query !== 'string' || query.length > 120) {
    return error(
      'invalid_arguments',
      'The description or payee query may contain up to 120 characters.'
    );
  }
  if (
    ('transaction_id' in args &&
      (typeof args.transaction_id !== 'string' || !args.transaction_id.trim())) ||
    ('amount' in args && (!Number.isFinite(args.amount) || args.amount <= 0)) ||
    ('currency' in args &&
      (typeof args.currency !== 'string' || !/^[A-Z]{3}$/.test(args.currency))) ||
    ('kind' in args && !TRANSACTION_EVENT_KINDS.includes(args.kind)) ||
    ('recurring_item_id' in args &&
      (typeof args.recurring_item_id !== 'string' || !args.recurring_item_id.trim())) ||
    ['linked', 'split'].some((k) => k in args && typeof args[k] !== 'boolean')
  ) {
    return error(
      'invalid_arguments',
      'Check the transaction ID, positive amount, uppercase currency and event kind.'
    );
  }
  const accounts = new Map(
    workbook.accounts.filter((a) => ['asset', 'liability'].includes(a.group)).map((a) => [a.id, a])
  );
  if (account_id !== undefined && (typeof account_id !== 'string' || !accounts.has(account_id))) {
    return error('invalid_arguments', 'Choose an existing asset or liability account ID.');
  }
  if (
    category_id !== undefined &&
    category_id !== '__uncategorized' &&
    (typeof category_id !== 'string' || !workbook.categories.some((c) => c.id === category_id))
  ) {
    return error('invalid_arguments', 'Choose an existing category ID.');
  }

  const queryText = query.trim().toLowerCase();
  const counterparties = new Map((workbook.counterparties || []).map((c) => [c.id, c.name]));
  const links = new Map();
  for (const {
    id,
    transactionId,
    recurringItemId,
    occurrenceDate,
    allocatedBaseAmount,
    decision,
    method
  } of workbook.recurringReconciliations || []) {
    if (!links.has(transactionId)) links.set(transactionId, []);
    links
      .get(transactionId)
      .push({ id, recurringItemId, occurrenceDate, allocatedBaseAmount, decision, method });
  }
  const payeeOf = (tx) =>
    label(tx.counterpartyId ? counterparties.get(tx.counterpartyId) : chatPayeeSuffix(tx)?.name);
  const read = createTransactionContributionReader(workbook);
  const warnings = new Set();
  let excluded = 0;
  let categorySpending = 0;
  const rows = getReportTransactions(workbook, { start: args.start_date, end: args.end_date })
    .filter((tx) => {
      if (args.transaction_id && tx.id !== args.transaction_id) return false;
      if ('split' in args && !!tx.categorySplits?.length !== args.split) return false;
      if ('linked' in args || args.recurring_item_id) {
        const trackers = (links.get(tx.id) || [])
          .filter((link) => link.decision === 'matched')
          .map((link) => link.recurringItemId);
        if (tx.recurringItemId) trackers.push(tx.recurringItemId);
        if ('linked' in args && !!trackers.length !== args.linked) return false;
        if (args.recurring_item_id && !trackers.includes(args.recurring_item_id)) return false;
      }
      if (
        queryText &&
        !label(tx.description).toLowerCase().includes(queryText) &&
        !payeeOf(tx).toLowerCase().includes(queryText)
      )
        return false;
      if (
        account_id &&
        tx.primaryAccountId !== account_id &&
        tx.secondaryAccountId !== account_id &&
        !tx.lines?.some((line) => line.accountId === account_id)
      )
        return false;
      const contribution = read(tx);
      if (args.kind && contribution.eventKind !== args.kind) return false;
      if (args.amount && contribution.nativeAmount !== args.amount) return false;
      if (args.currency && contribution.nativeCurrency !== args.currency) return false;
      if (category_id) {
        const allocations = getTransactionCategoryAllocations(tx, contribution.metrics.expense);
        if (!allocations.some((part) => part.categoryId === category_id)) return false;
        for (const allocation of allocations) {
          if (allocation.categoryId === category_id)
            categorySpending = roundMoney(categorySpending + allocation.baseAmount);
        }
      }
      if (!contribution.resolved) excluded++;
      for (const warning of contribution.warnings) warnings.add(warning.code);
      const date = normalizeDateKey(tx.date);
      if (!date) warnings.add('includes_undated_records');
      if (date > today) warnings.add('range_includes_future_dates');
      return true;
    })
    .sort(
      (a, b) =>
        normalizeDateKey(b.date).localeCompare(normalizeDateKey(a.date)) ||
        String(b.id).localeCompare(String(a.id))
    );
  // Keep the same report semantics as analyze_spending. Page size limits only
  // the evidence rows, not totals. A category can cover part of a split purchase.
  const flow = buildMonthlyCashFlowReport({ ...workbook, transactions: rows });
  for (const warning of flow.limitations) warnings.add(warning);
  const hasPricedRows = rows.length > excluded;
  const page = rows.slice(offset, offset + limit).map((tx) => {
    const contribution = read(tx);
    const payee = payeeOf(tx);
    return {
      id: tx.id,
      date: normalizeDateKey(tx.date) || null,
      description: label(tx.description),
      template: tx.template,
      primaryAccountId: tx.primaryAccountId,
      ...(tx.secondaryAccountId ? { secondaryAccountId: tx.secondaryAccountId } : {}),
      ...(tx.fxRateToBase > 0 ? { fxRateToBase: tx.fxRateToBase } : {}),
      ...(tx.categorySplits?.length
        ? {
            categorySplits: tx.categorySplits.map(({ categoryId, amount }) => ({
              category: categoryId,
              amount
            }))
          }
        : {}),
      ...(tx.recurringItemId
        ? {
            recurringItemId: tx.recurringItemId,
            recurringOccurrenceDate: tx.recurringOccurrenceDate
          }
        : {}),
      ...(links.has(tx.id) ? { recurringReconciliations: links.get(tx.id) } : {}),
      ...(payee ? { payee } : {}),
      kind: contribution.eventKind,
      amount: contribution.nativeAmount,
      currency: contribution.nativeCurrency,
      base_amount: contribution.resolved ? contribution.baseAmount : null,
      base_spending: contribution.resolved ? contribution.metrics.expense : null,
      base_net_cash_flow: contribution.resolved ? contribution.metrics.cashFlow : null,
      categories: getTransactionCategoryAllocations(tx).map(({ categoryId, amount }) => ({
        id: categoryId,
        amount
      })),
      accounts: (tx.lines || [])
        .filter((line) => accounts.has(line.accountId))
        .map((line) => accountMovement(line, accounts.get(line.accountId), workbook.currency)),
      warnings: contribution.warnings.map((warning) => warning.code)
    };
  });
  return {
    transactions: page,
    matched: rows.length,
    matched_transaction_totals: hasPricedRows ? flowTotals(flow.summary) : null,
    ...(category_id ? { matched_category_spending: hasPricedRows ? categorySpending : null } : {}),
    excluded_transactions: excluded,
    warnings: [...warnings],
    next_offset: offset + page.length < rows.length ? offset + page.length : null
  };
}

function flowTotals(row) {
  return {
    income: row.income,
    spending: row.expense,
    debt_principal: row.debt,
    savings: row.savings,
    cash_inflow: row.inflow,
    cash_outflow: row.outflow,
    net_cash_flow: row.net,
    transfer_count: row.transferCount
  };
}

// Restrict budget actuals to the requested dates. Use the complete ledger when
// reconciling bills because a payment can be posted outside its due month.
function plans(workbook, transactions, months, start, end, today, warnings) {
  const budgets = [];
  const bills = [];
  let paid = 0;
  let missingSheets = 0;
  const sheets = new Map(
    (workbook.sheets || []).map((sheet) => [
      sheet.monthKey || monthKey(Number(workbook.year) * 12 + Number(sheet.monthIndex)),
      sheet
    ])
  );
  for (const month of months) {
    const sheet = sheets.get(month);
    if (!sheet) {
      missingSheets++;
    } else {
      const summary = buildBudgetSummary({ ...workbook, transactions }, sheet);
      if (summary.unresolved.manualItems.length || summary.unresolved.commitmentCount) {
        warnings.add('unpriced_budget_or_commitment');
      }
      for (const row of summary.rows) {
        if (!row.planned && !row.committed) continue;
        budgets.push({
          month,
          category_id: row.categoryId,
          name: label(row.categoryName),
          type: row.categoryType,
          month_plan: row.planned,
          month_commitments: row.committed,
          actual_in_range: row.actual
        });
      }
    }
    // A tracker can still be due in a month that has no budget sheet.
    if (!workbook.recurringItems?.length) continue;
    for (const row of monthRows(workbook, month, today)) {
      if (row.dueDate < start || row.dueDate > end) continue;
      if (row.status === 'Paid') {
        paid++;
        continue;
      }
      if (!row.baseAmountVerified) warnings.add('unpriced_bill');
      bills.push({
        category_id: row.categoryId,
        due_date: row.dueDate,
        status: row.status,
        scheduled_amount: row.nativeAmount,
        currency: row.nativeCurrency,
        ...(row.possibleTransaction ? { possible_existing_payment: true } : {}),
        ...(row.status === 'Partial' ? { remaining_amount: row.paymentAmount } : {})
      });
    }
  }
  if (missingSheets) warnings.add('missing_monthly_budget_sheets');
  bills.sort((a, b) => a.due_date.localeCompare(b.due_date));
  return {
    budgets: budgets.slice(0, 80),
    omitted_budget_rows: Math.max(0, budgets.length - 80),
    paid_bill_count: paid,
    other_bills: bills.slice(0, 40),
    omitted_bills: Math.max(0, bills.length - 40)
  };
}

function analyzeSpending(workbook, args, today) {
  const end = args.end_date || (args.start_date ? today : monthEnd(today.slice(0, 7), -1));
  const start = args.start_date || monthKey(monthIndex(end) - 2) + '-01';
  const monthCount = monthIndex(end) - monthIndex(start) + 1;
  if (!iso(start) || !iso(end) || end < start || monthCount > 24) {
    return error(
      'invalid_arguments',
      'Choose an ordered date range covering at most 24 calendar months.'
    );
  }
  const months = Array.from({ length: monthCount }, (_, i) => monthKey(monthIndex(start) + i));
  const transactions = getReportTransactions(workbook, { start, end });
  const flow = buildMonthlyCashFlowReport(workbook, { start, end });
  const spending = buildCategorySpendingReport(workbook, { start, end });
  const warnings = new Set([...flow.limitations, ...spending.limitations]);
  const read = createTransactionContributionReader(workbook);
  const frequency = new Map();
  const excluded = new Map();
  const pricedMonths = new Set();
  let first = null;
  let last = null;
  for (const tx of transactions) {
    const date = normalizeDateKey(tx.date);
    const month = date.slice(0, 7);
    if (!first || date < first) first = date;
    if (!last || date > last) last = date;
    const contribution = read(tx);
    for (const warning of contribution.warnings) warnings.add(warning.code);
    if (!contribution.resolved) {
      excluded.set(month, (excluded.get(month) || 0) + 1);
      continue;
    }
    pricedMonths.add(month);
    if (contribution.flowKind !== 'expense') continue;
    for (const allocation of getTransactionCategoryAllocations(tx, contribution.metrics.expense)) {
      const entry = frequency.get(allocation.categoryId) || {
        purchases: 0,
        refunds: 0,
        monthly: new Map()
      };
      if (contribution.eventKind === 'purchase') entry.purchases++;
      if (contribution.eventKind === 'merchant_refund') entry.refunds++;
      entry.monthly.set(month, roundMoney((entry.monthly.get(month) || 0) + allocation.baseAmount));
      frequency.set(allocation.categoryId, entry);
    }
  }
  const byMonth = new Map(flow.months.map((row) => [row.monthKey, row]));
  const completeMonth = (month) =>
    month &&
    byMonth.has(month) &&
    !excluded.has(month) &&
    start <= month + '-01' &&
    monthEnd(month) <= end &&
    month < today.slice(0, 7);
  const monthly = months.map((month, index) => {
    const row = byMonth.get(month);
    const previous = months[index - 1];
    const comparable = completeMonth(month) && completeMonth(previous);
    return {
      month,
      totals: pricedMonths.has(month) ? flowTotals(row) : null,
      excluded_transactions: excluded.get(month) || 0,
      spending_change: comparable ? roundMoney(row.expense - byMonth.get(previous).expense) : null
    };
  });
  const categories = spending.rows.slice(0, 50).map((row) => {
    const entry = frequency.get(row.categoryId);
    return {
      id: row.categoryId,
      name: label(row.categoryName),
      total: row.total,
      purchase_count: entry.purchases,
      refund_count: entry.refunds,
      monthly_spending: months.map((month) =>
        pricedMonths.has(month) ? entry.monthly.get(month) || 0 : null
      )
    };
  });
  if (!transactions.length) warnings.add('no_records_in_range');
  if (months.some((month) => !byMonth.has(month))) warnings.add('months_without_records');
  if (workbook.transactions.some((tx) => !normalizeDateKey(tx.date)))
    warnings.add('undated_records_excluded');
  if (end > today) warnings.add('range_includes_future_dates');
  if (end >= today || start.slice(-2) !== '01' || monthEnd(end.slice(0, 7)) !== end)
    warnings.add('partial_month');
  const { totals, active } = positionAsOf(workbook, end, warnings);
  return {
    start_date: start,
    end_date: end,
    totals: flowTotals(flow.summary),
    position_at_end: { as_of: end, active_accounts: active.length, ...totals },
    months: monthly,
    categories,
    omitted_categories: spending.rows.length - categories.length,
    ...plans(workbook, transactions, months, start, end, today, warnings),
    coverage: {
      first_record: first,
      last_record: last,
      matched_transactions: transactions.length,
      months_without_records: months.filter((month) => !byMonth.has(month)),
      months_with_excluded_transactions: months.filter((month) => excluded.has(month)),
      excluded_transactions: [...excluded.values()].reduce((sum, value) => sum + value, 0)
    },
    warnings: [...warnings]
  };
}

export function readChatTool(workbook, name, args = {}, { today, revision } = {}) {
  if (
    !workbook?.id ||
    !Array.isArray(workbook.accounts) ||
    !Array.isArray(workbook.categories) ||
    !Array.isArray(workbook.transactions) ||
    !workbook.currency ||
    !iso(today)
  ) {
    return error('workbook_unavailable', 'Open a valid workbook in Cavalry before reading.');
  }
  if (typeof name !== 'string' || !Object.hasOwn(FIELDS, name))
    return error('unknown_tool', 'Unsupported financial query.');
  if (
    !args ||
    typeof args !== 'object' ||
    Array.isArray(args) ||
    Object.keys(args).some((key) => !FIELDS[name].includes(key))
  ) {
    return error('invalid_arguments', 'Only documented fields are allowed.');
  }
  if (
    ['start_date', 'end_date', 'as_of_date'].some((key) => key in args && !iso(args[key])) ||
    (args.start_date && args.end_date && args.start_date > args.end_date)
  ) {
    return error('invalid_arguments', 'Date filters must be valid YYYY-MM-DD dates in order.');
  }
  const data =
    name === 'get_workbook_context'
      ? context(workbook, args, today)
      : name === 'read_record_memo'
        ? recordMemo(workbook, args, today)
        : name === 'find_transactions'
          ? findTransactions(workbook, args, today)
          : analyzeSpending(workbook, args, today);
  if (data.ok === false) return data;
  return {
    ok: true,
    result: {
      workbook_id: workbook.id,
      revision,
      today,
      currency: workbook.currency,
      ...data
    }
  };
}
