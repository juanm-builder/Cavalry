import { normalizeDateKey, roundMoney } from '../../domain/money.js';
import { buildManualLedgerTransaction } from '../../domain/ledger/transactions.js';
import { normalizeCsvHeader, parseCsv, parseCsvNumber } from './csv-import-parser.js';
import { getCsvPrimaryAccountId } from './csv-transaction-account.js';

const COLUMN_ALIASES = Object.freeze({
  transactionId: ['transaction_id', 'id'],
  date: ['date', 'transaction_date', 'posted_date', 'posting_date'],
  description: ['description', 'memo', 'merchant', 'payee', 'details'],
  amount: ['amount', 'transaction_amount'],
  debit: ['debit', 'withdrawal', 'spent', 'expense'],
  credit: ['credit', 'deposit', 'received', 'income'],
  currency: ['currency', 'original_currency'],
  account: ['account', 'account_name', 'primary_account'],
  accountId: ['account_id', 'primary_account_id'],
  category: ['category', 'category_name'],
  categoryId: ['category_id'],
  categorySplits: ['category_splits'],
  fxRateToBase: ['fx_rate_to_base'],
  template: ['template', 'type', 'direction', 'transaction_type'],
  note: ['note', 'notes'],
  reference: ['reference', 'ref']
});

function asString(value) {
  return String(value == null ? '' : value).trim();
}

function textKey(value) {
  return asString(value).toLowerCase().replace(/\s+/g, ' ');
}

function makeIssue(severity, code, message, detail = {}) {
  return Object.assign({ severity, code, message }, detail);
}

function hasError(issues) {
  return issues.some((issue) => issue.severity === 'error');
}

function hasWarning(issues) {
  return issues.some((issue) => issue.severity === 'warning');
}

function normalizeCurrency(value, workbook) {
  return (
    asString(value).toUpperCase() || asString(workbook && workbook.currency).toUpperCase() || 'PHP'
  );
}

function parseDate(value) {
  const raw = asString(value);
  if (!raw) {
    return '';
  }
  const normalized = normalizeDateKey(raw);
  if (normalized) {
    return normalized;
  }
  const slash = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw);
  if (!slash) {
    return '';
  }
  const [, month, day, year] = slash;
  return normalizeDateKey(`${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
}

function mapColumns(headers, overrides = {}) {
  const available = new Set((headers || []).map(normalizeCsvHeader).filter(Boolean));
  const mapping = {};
  Object.entries(COLUMN_ALIASES).forEach(([field, aliases]) => {
    const override = overrides[field] ? normalizeCsvHeader(overrides[field]) : '';
    if (override && available.has(override)) {
      mapping[field] = override;
      return;
    }
    mapping[field] = aliases.find((alias) => available.has(alias)) || '';
  });
  return mapping;
}

function valueFor(row, mapping, field) {
  const key = mapping[field];
  if (!(key && row && row.values)) {
    return '';
  }
  return row.values[key] == null ? '' : row.values[key];
}

function buildLookup(items, label) {
  const byId = new Map();
  const byName = new Map();
  (Array.isArray(items) ? items : []).forEach((item) => {
    const id = asString(item && item.id);
    const name = textKey(item && item.name);
    if (id) {
      byId.set(id, item);
    }
    if (name) {
      const matches = byName.get(name) || [];
      matches.push(item);
      byName.set(name, matches);
    }
  });
  return { byId, byName, label };
}

function resolveLookupValue(lookup, rawId, rawName, options = {}) {
  const id = asString(rawId);
  const name = asString(rawName);
  const issues = [];
  if (id) {
    const found = lookup.byId.get(id) || null;
    if (!found) {
      issues.push(
        makeIssue(
          'error',
          `${lookup.label}_id_not_found`,
          `No ${lookup.label} matches the provided ID.`,
          { value: id }
        )
      );
      return { value: null, issues };
    }
    if (found.isActive === false && options.allowArchived !== true) {
      issues.push(
        makeIssue('error', `${lookup.label}_archived`, `The matched ${lookup.label} is archived.`, {
          value: id
        })
      );
    }
    return { value: found, issues };
  }
  if (!name) {
    issues.push(
      makeIssue(
        'error',
        `${lookup.label}_missing`,
        `Choose a ${lookup.label} for this imported row.`
      )
    );
    return { value: null, issues };
  }
  const matches = lookup.byName.get(textKey(name)) || [];
  if (!matches.length) {
    issues.push(
      makeIssue(
        'error',
        `${lookup.label}_not_found`,
        `No ${lookup.label} matches the imported name.`,
        { value: name }
      )
    );
    return { value: null, issues };
  }
  if (matches.length > 1) {
    issues.push(
      makeIssue(
        'error',
        `${lookup.label}_ambiguous`,
        `More than one ${lookup.label} matches the imported name.`,
        { value: name }
      )
    );
    return { value: null, issues };
  }
  const found = matches[0];
  if (found.isActive === false && options.allowArchived !== true) {
    issues.push(
      makeIssue('error', `${lookup.label}_archived`, `The matched ${lookup.label} is archived.`, {
        value: name
      })
    );
  }
  return { value: found, issues };
}

function parseAmount(row, mapping) {
  const issues = [];
  const debitRaw = asString(valueFor(row, mapping, 'debit'));
  const creditRaw = asString(valueFor(row, mapping, 'credit'));
  const hasDebit = debitRaw !== '';
  const hasCredit = creditRaw !== '';
  if (hasDebit || hasCredit) {
    const debit = hasDebit ? parseCsvNumber(debitRaw) : 0;
    const credit = hasCredit ? parseCsvNumber(creditRaw) : 0;
    if (!Number.isFinite(debit) || debit < 0) {
      issues.push(makeIssue('error', 'invalid_debit', 'Debit must be a non-negative number.'));
    }
    if (!Number.isFinite(credit) || credit < 0) {
      issues.push(makeIssue('error', 'invalid_credit', 'Credit must be a non-negative number.'));
    }
    if (Number.isFinite(debit) && debit > 0 && Number.isFinite(credit) && credit > 0) {
      issues.push(
        makeIssue(
          'error',
          'both_debit_and_credit',
          'A row cannot have both debit and credit amounts.'
        )
      );
    }
    if (!hasError(issues)) {
      if (credit > 0) {
        return { amount: roundMoney(credit), direction: 'income', issues };
      }
      if (debit > 0) {
        return { amount: roundMoney(debit), direction: 'expense', issues };
      }
      issues.push(makeIssue('error', 'amount_missing', 'Enter a positive debit or credit amount.'));
    }
    return { amount: 0, direction: '', issues };
  }

  const raw = asString(valueFor(row, mapping, 'amount'));
  const amount = parseCsvNumber(raw);
  if (!Number.isFinite(amount) || amount === 0) {
    return {
      amount: 0,
      direction: '',
      issues: [makeIssue('error', 'amount_invalid', 'Amount must be a non-zero number.')]
    };
  }
  return {
    amount: roundMoney(Math.abs(amount)),
    direction: amount < 0 ? 'expense' : '',
    issues
  };
}

function templateFromText(value) {
  const key = textKey(value).replace(/[\s-]+/g, '_');
  if (['income', 'income_received', 'credit', 'deposit', 'received'].includes(key))
    return 'income_received';
  if (['expense', 'expense_paid', 'debit', 'withdrawal', 'paid', 'payment'].includes(key))
    return 'expense_paid';
  if (['expense_charged', 'charge', 'charged', 'credit_card'].includes(key))
    return 'expense_charged';
  if (['refund', 'merchant_refund', 'chargeback', 'reversal'].includes(key))
    return 'merchant_refund';
  if (
    ['transfer', 'debt_payment', 'liability_payment', 'opening_balance', 'manual_journal'].includes(
      key
    )
  )
    return key;
  return '';
}

function deriveTemplate({ explicitTemplate, amountDirection, account, category, issues }) {
  const template = templateFromText(explicitTemplate);
  if (template) {
    if (
      template === 'transfer' ||
      template === 'debt_payment' ||
      template === 'liability_payment' ||
      template === 'opening_balance' ||
      template === 'manual_journal'
    ) {
      issues.push(
        makeIssue(
          'error',
          'unsupported_template',
          'CSV import supports income, expense and merchant refund rows only.',
          { template }
        )
      );
      return '';
    }
    return template;
  }
  if (category && category.type === 'income') {
    return 'income_received';
  }
  if (category && category.type === 'expense') {
    if (account && account.group === 'liability') {
      return 'expense_charged';
    }
    return 'expense_paid';
  }
  if (amountDirection === 'income') {
    return 'income_received';
  }
  if (amountDirection === 'expense') {
    if (account && account.group === 'liability') {
      return 'expense_charged';
    }
    return 'expense_paid';
  }
  issues.push(
    makeIssue(
      'error',
      'ambiguous_direction',
      'The row needs an income or expense template, category, or signed amount.'
    )
  );
  return '';
}

function validateResolvedShape(account, category, template, amountDirection, accountsById, issues) {
  if (category && !accountsById.has(asString(category.linkedAccountId))) {
    issues.push(
      makeIssue(
        'error',
        'category_missing_linked_account',
        'The matched category is missing a linked ledger account.',
        {
          categoryId: category.id
        }
      )
    );
  }
  const receivesFunds = template === 'income_received' || template === 'merchant_refund';
  if (template && amountDirection && receivesFunds !== (amountDirection === 'income')) {
    issues.push(
      makeIssue(
        'error',
        'amount_direction_mismatch',
        'The amount direction conflicts with the transaction type or category.'
      )
    );
  }
  if (template === 'merchant_refund') {
    if (category?.type !== 'expense') {
      issues.push(
        makeIssue('error', 'category_type_mismatch', 'Refunds require an expense category.')
      );
    }
    if (!['asset', 'liability'].includes(account?.group)) {
      issues.push(
        makeIssue(
          'error',
          'account_type_mismatch',
          'Refunds require an asset or liability account.'
        )
      );
    }
  }
  if (template === 'income_received') {
    if (!(category && category.type === 'income')) {
      issues.push(
        makeIssue('error', 'category_type_mismatch', 'Income imports require an income category.')
      );
    }
    if (!(account && account.group === 'asset')) {
      issues.push(
        makeIssue('error', 'account_type_mismatch', 'Income imports require an asset account.')
      );
    }
  }
  if (template === 'expense_paid') {
    if (!(category && category.type === 'expense')) {
      issues.push(
        makeIssue('error', 'category_type_mismatch', 'Expense imports require an expense category.')
      );
    }
    if (!(account && account.group === 'asset')) {
      issues.push(
        makeIssue('error', 'account_type_mismatch', 'Paid expenses require an asset account.')
      );
    }
  }
  if (template === 'expense_charged') {
    if (!(category && category.type === 'expense')) {
      issues.push(
        makeIssue(
          'error',
          'category_type_mismatch',
          'Charged expenses require an expense category.'
        )
      );
    }
    if (!(account && account.group === 'liability')) {
      issues.push(
        makeIssue('error', 'account_type_mismatch', 'Charged expenses require a liability account.')
      );
    }
  }
}

function duplicateKey(workbook, transaction, accountsById) {
  // A reordered split is the same purchase, but a different allocation is not.
  const splits = transaction.categorySplits;
  const allocation =
    Array.isArray(splits) && splits.length
      ? splits
          .map((part) => [part?.categoryId, Number(part?.amount)])
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      : asString(transaction.categoryId);
  return JSON.stringify([
    asString(transaction.date),
    roundMoney(transaction.amount),
    normalizeCurrency(transaction.originalCurrency || transaction.currency, workbook),
    allocation,
    getCsvPrimaryAccountId(transaction, accountsById),
    textKey(transaction.description),
    transaction.template === 'merchant_refund'
  ]);
}

function buildPreviewLookups(workbook) {
  const accountLookup = buildLookup(workbook.accounts, 'account');
  const categoryLookup = buildLookup(workbook.categories, 'category');
  const existing = new Map();
  for (const transaction of Array.isArray(workbook.transactions) ? workbook.transactions : []) {
    if (!transaction) continue;
    const key = duplicateKey(workbook, transaction, accountLookup.byId);
    if (!existing.has(key)) existing.set(key, transaction);
  }
  return { accountLookup, categoryLookup, existing, imported: new Map() };
}

function createPreviewId(prefix, index, rowNumber) {
  return `${prefix}_preview_${String(rowNumber)}_${String(index)}`;
}

function buildRowPreview(workbook, row, rowIndex, mapping, options, lookups) {
  const issues = Array.isArray(row.issues) ? row.issues.slice() : [];
  const { accountLookup, categoryLookup, existing, imported } = lookups;
  const date = parseDate(valueFor(row, mapping, 'date'));
  if (!date) {
    issues.push(makeIssue('error', 'date_invalid', 'Enter a valid transaction date.'));
  }
  const amountResult = parseAmount(row, mapping);
  issues.push(...amountResult.issues);
  const rateText = asString(valueFor(row, mapping, 'fxRateToBase'));
  const fxRateToBase = Number(rateText);
  if (
    rateText &&
    (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(rateText) ||
      !Number.isFinite(fxRateToBase) ||
      fxRateToBase <= 0)
  ) {
    issues.push(
      makeIssue('error', 'invalid_fx_rate', 'Enter a positive exchange rate to the base currency.')
    );
  }
  const accountMatch = resolveLookupValue(
    accountLookup,
    valueFor(row, mapping, 'accountId'),
    valueFor(row, mapping, 'account'),
    options
  );
  const categoryMatch = resolveLookupValue(
    categoryLookup,
    valueFor(row, mapping, 'categoryId'),
    valueFor(row, mapping, 'category'),
    options
  );
  issues.push(...accountMatch.issues, ...categoryMatch.issues);
  const template = deriveTemplate({
    explicitTemplate: valueFor(row, mapping, 'template'),
    amountDirection: amountResult.direction,
    account: accountMatch.value,
    category: categoryMatch.value,
    issues
  });
  validateResolvedShape(
    accountMatch.value,
    categoryMatch.value,
    template,
    amountResult.direction,
    accountLookup.byId,
    issues
  );

  const fields = {
    template,
    date,
    description: asString(valueFor(row, mapping, 'description')),
    amount: amountResult.amount,
    ...(rateText && fxRateToBase > 0 && Number.isFinite(fxRateToBase) ? { fxRateToBase } : {}),
    currency: normalizeCurrency(valueFor(row, mapping, 'currency'), workbook),
    primaryAccountId: accountMatch.value ? asString(accountMatch.value.id) : '',
    categoryId: categoryMatch.value ? asString(categoryMatch.value.id) : '',
    note: String(valueFor(row, mapping, 'note') || ''),
    reference:
      asString(valueFor(row, mapping, 'reference')) ||
      `csv:${String(row.lineNumber || rowIndex + 2)}`
  };

  const splitText = asString(valueFor(row, mapping, 'categorySplits'));
  if (splitText) {
    try {
      fields.categorySplits = JSON.parse(splitText);
      if (
        !Array.isArray(fields.categorySplits) ||
        fields.categorySplits.length < 2 ||
        fields.categorySplits[0]?.categoryId !== fields.categoryId
      ) {
        issues.push(
          makeIssue(
            'error',
            'invalid_category_splits',
            'Invalid split categories or primary category.'
          )
        );
      }
    } catch {
      issues.push(
        makeIssue('error', 'invalid_category_splits', 'Could not read the split categories.')
      );
    }
  }
  let transaction = null;
  if (!hasError(issues)) {
    try {
      transaction = buildManualLedgerTransaction(workbook, fields, null, rowIndex, {
        source: 'csv_import',
        reference: fields.reference,
        createId: (prefix, index) => createPreviewId(prefix, index, row.lineNumber || rowIndex + 2)
      });
      const key = duplicateKey(workbook, transaction, accountLookup.byId);
      const duplicate = existing.get(key);
      const sourceId = asString(valueFor(row, mapping, 'transactionId'));
      const sourceKey = sourceId
        ? JSON.stringify([sourceId])
        : JSON.stringify([key, asString(valueFor(row, mapping, 'reference')), fields.note]);
      if (duplicate) {
        issues.push(
          makeIssue(
            'warning',
            'duplicate_candidate',
            'This row looks like an existing transaction.',
            {
              transactionId: duplicate.id
            }
          )
        );
      } else if (imported.has(sourceKey)) {
        const lineNumber = imported.get(sourceKey);
        issues.push(
          makeIssue('warning', 'duplicate_candidate', `This row matches CSV line ${lineNumber}.`, {
            lineNumber
          })
        );
      } else if (!hasWarning(issues)) {
        imported.set(sourceKey, row.lineNumber || rowIndex + 2);
      }
    } catch (error) {
      issues.push(
        makeIssue(
          'error',
          'transaction_build_failed',
          error && error.message ? error.message : 'Unable to build this transaction.'
        )
      );
    }
  }

  const status = hasError(issues) || hasWarning(issues) ? 'needs_review' : 'ready';
  return {
    id: `row_${String(row.lineNumber || rowIndex + 2)}`,
    sourceLineNumber: row.lineNumber || rowIndex + 2,
    status,
    issues,
    fields,
    transaction
  };
}

function summarizeRows(rows, parseResult) {
  return {
    totalRows: rows.length,
    readyRows: rows.filter((row) => row.status === 'ready').length,
    needsReviewRows: rows.filter((row) => row.status === 'needs_review').length,
    duplicateWarnings: rows.filter((row) =>
      row.issues.some((issue) => issue.code === 'duplicate_candidate')
    ).length,
    errorCount:
      (parseResult.errors || []).filter((issue) => issue.severity === 'error').length +
      rows.reduce(
        (sum, row) => sum + row.issues.filter((issue) => issue.severity === 'error').length,
        0
      ),
    warningCount:
      (parseResult.errors || []).filter((issue) => issue.severity === 'warning').length +
      rows.reduce(
        (sum, row) => sum + row.issues.filter((issue) => issue.severity === 'warning').length,
        0
      )
  };
}

export function buildImportPreview(workbook, csvText, options = {}) {
  const parseResult = typeof csvText === 'string' ? parseCsv(csvText) : csvText;
  const mapping = mapColumns(parseResult && parseResult.normalizedHeaders, options.mapping || {});
  const parseErrors = parseResult && Array.isArray(parseResult.errors) ? parseResult.errors : [];
  // Structural errors can change which value belongs to a column. Never build
  // an applicable preview from a file with ambiguous headers or broken quoting.
  const sourceRows =
    !hasError(parseErrors) && Array.isArray(parseResult?.rows) ? parseResult.rows : [];
  const lookups = sourceRows.length ? buildPreviewLookups(workbook || {}) : null;
  const rows = sourceRows.map((row, index) =>
    buildRowPreview(workbook || {}, row, index, mapping, options, lookups)
  );
  return {
    ok:
      parseErrors.every((issue) => issue.severity !== 'error') &&
      rows.every((row) => row.status === 'ready'),
    mapping,
    headers: parseResult && Array.isArray(parseResult.headers) ? parseResult.headers : [],
    parseIssues: parseErrors,
    rows,
    summary: summarizeRows(rows, { errors: parseErrors })
  };
}
