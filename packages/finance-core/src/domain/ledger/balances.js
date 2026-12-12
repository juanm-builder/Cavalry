import { normalizeDateKey, roundMoney } from '../money.js';

export function isNaturalDebitGroup(group) {
  return ['asset', 'expense'].includes(String(group || 'asset'));
}

export function getAccountById(workbook, accountId) {
  return workbook && workbook.accounts
    ? workbook.accounts.find((account) => account.id === accountId) || null
    : null;
}

function indexAccounts(workbook) {
  const accounts = new Map();
  (workbook && workbook.accounts ? workbook.accounts : []).forEach((account) => {
    // Preserve getAccountById's first-match behavior for legacy duplicate IDs.
    if (!accounts.has(account.id)) accounts.set(account.id, account);
  });
  return accounts;
}

// Collect only the requested balances. A snapshot shares one account index and
// one ordered pass over the postings so each view uses the same date cutoff.
function collectBalances(workbook, asOfDate, { amountField, native, valuation, byCurrency }) {
  const cutoff = normalizeDateKey(asOfDate);
  const accounts = indexAccounts(workbook);
  const amounts = Object.create(null);
  const nativeBalances = Object.create(null);
  const valued = Object.create(null);
  const nativeTotals = new Map();
  const buckets = Object.create(null);
  for (const id of accounts.keys()) {
    if (amountField != null) amounts[id] = 0;
    if (native) nativeBalances[id] = 0;
    if (valuation) valued[id] = 0;
    if (byCurrency) buckets[id] = {};
  }

  for (const transaction of workbook?.transactions || []) {
    if (!Array.isArray(transaction?.lines)) continue;
    if (cutoff) {
      const date = normalizeDateKey(transaction.date);
      if (!date || date > cutoff) continue;
    }
    for (const line of transaction.lines) {
      const account = line && accounts.get(line.accountId);
      if (!account) continue;
      const id = account.id;
      const sign = getLineBalanceSign(account, line);
      if (amountField != null) {
        amounts[id] = roundMoney(amounts[id] + sign * (Number(line[amountField]) || 0));
      }
      if (!valuation && !native && !byCurrency) continue;
      const amount = Number(line.amount);
      const currency = (byCurrency || valuation) && getLineCurrency(workbook, account, line);
      if (valuation) {
        if (!Number.isFinite(amount)) {
          valued[id] = roundMoney(valued[id] + sign * (Number(line.baseAmount) || 0));
        } else {
          // Convert the remaining native balance once, after netting all postings.
          if (!nativeTotals.has(id)) nativeTotals.set(id, new Map());
          const totals = nativeTotals.get(id);
          const bucket = totals.get(currency) || { cents: 0, historicalCents: 0 };
          bucket.cents += sign * Math.round(amount * 100);
          bucket.historicalCents += sign * Math.round((Number(line.baseAmount) || 0) * 100);
          totals.set(currency, bucket);
        }
      }
      if (native || byCurrency) {
        const delta = sign * (amount || 0);
        if (native) nativeBalances[id] = roundMoney(nativeBalances[id] + delta);
        if (byCurrency) {
          const bucket = buckets[id];
          bucket[currency] = roundMoney((bucket[currency] || 0) + delta);
        }
      }
    }
  }
  const base = getWorkbookBaseCurrency(workbook);
  for (const [id, totals] of nativeTotals) {
    for (const [currency, bucket] of totals) {
      if (bucket.cents === 0) continue;
      const rate = getConfiguredFxRate(workbook, currency, base);
      const value =
        rate > 0
          ? Math.sign(bucket.cents) * roundMoney((Math.abs(bucket.cents) / 100) * rate)
          : bucket.historicalCents / 100;
      valued[id] = roundMoney(valued[id] + value);
    }
  }
  return {
    amounts: { ...amounts },
    native: { ...nativeBalances },
    valuation: { ...valued },
    nativeByCurrency: { ...buckets }
  };
}

export function getLedgerBalancesByField(workbook, asOfDate = '', amountField = 'baseAmount') {
  return collectBalances(workbook, asOfDate, { amountField }).amounts;
}

export function getLedgerHistoricalBalancesAsOf(workbook, asOfDate = '') {
  return getLedgerBalancesByField(workbook, asOfDate, 'baseAmount');
}

export function getLedgerHistoricalBalances(workbook) {
  return getLedgerHistoricalBalancesAsOf(workbook, '');
}

export function getLedgerNativeBalancesAsOf(workbook, asOfDate = '') {
  return getLedgerBalancesByField(workbook, asOfDate, 'amount');
}

export function getLedgerNativeBalances(workbook) {
  return getLedgerNativeBalancesAsOf(workbook, '');
}

function normalizeCurrency(value, fallback = '') {
  return String(value || fallback)
    .trim()
    .toUpperCase();
}

function getWorkbookBaseCurrency(workbook) {
  return normalizeCurrency(workbook && workbook.currency, 'PHP') || 'PHP';
}

export function getConfiguredFxRate(workbook, fromCurrency, toCurrency) {
  const from = normalizeCurrency(fromCurrency, getWorkbookBaseCurrency(workbook));
  const to = normalizeCurrency(toCurrency, getWorkbookBaseCurrency(workbook));
  if (from === to) {
    return 1;
  }

  const rates = Array.isArray(workbook && workbook.fxRates) ? workbook.fxRates : [];
  const exact = rates.find(
    (rate) =>
      normalizeCurrency(rate && rate.fromCurrency) === from &&
      normalizeCurrency(rate && rate.toCurrency) === to &&
      Number.isFinite(Number(rate?.rate)) &&
      Number(rate?.rate) > 0
  );
  if (exact) {
    return Number(exact.rate);
  }
  const inverse = rates.find(
    (rate) =>
      normalizeCurrency(rate && rate.fromCurrency) === to &&
      normalizeCurrency(rate && rate.toCurrency) === from &&
      Number.isFinite(Number(rate?.rate)) &&
      Number(rate?.rate) > 0
  );
  if (inverse) {
    return 1 / Number(inverse.rate);
  }

  const base = getWorkbookBaseCurrency(workbook);
  const usdToBaseRate =
    Number(workbook && workbook.settings && workbook.settings.usdToBaseRate) || 0;
  if (Number.isFinite(usdToBaseRate) && usdToBaseRate > 0) {
    if (from === 'USD' && to === base) {
      return usdToBaseRate;
    }
    if (from === base && to === 'USD') {
      return 1 / usdToBaseRate;
    }
  }
  return 0;
}

function getLineCurrency(workbook, account, line) {
  return normalizeCurrency(
    line && line.currency,
    normalizeCurrency(account && account.currency, getWorkbookBaseCurrency(workbook))
  );
}

function getLineBalanceSign(account, line) {
  const positive = isNaturalDebitGroup(account && account.group)
    ? line && line.direction === 'debit'
    : line && line.direction === 'credit';
  return positive ? 1 : -1;
}

export function convertLedgerLineToBase(workbook, line, account = null) {
  const baseCurrency = getWorkbookBaseCurrency(workbook);
  const sourceCurrency = getLineCurrency(workbook, account, line);
  const amount = Number(line && line.amount);
  const historicalBaseAmount = Number(line && line.baseAmount) || 0;
  if (!Number.isFinite(amount)) {
    return roundMoney(historicalBaseAmount);
  }
  if (sourceCurrency === baseCurrency) {
    return roundMoney(amount);
  }
  const rate = getConfiguredFxRate(workbook, sourceCurrency, baseCurrency);
  return rate > 0 ? roundMoney(amount * rate) : roundMoney(historicalBaseAmount);
}

export function getLedgerValuationBalancesAsOf(workbook, asOfDate = '') {
  return collectBalances(workbook, asOfDate, { valuation: true }).valuation;
}

export function getLedgerValuationBalances(workbook) {
  return getLedgerValuationBalancesAsOf(workbook, '');
}

export function getLedgerNativeBalancesByCurrencyAsOf(workbook, asOfDate = '') {
  return collectBalances(workbook, asOfDate, { byCurrency: true }).nativeByCurrency;
}

export function getLedgerNativeBalancesByCurrency(workbook) {
  return getLedgerNativeBalancesByCurrencyAsOf(workbook, '');
}

function getCurrencyIntegrityFromBuckets(workbook, account, currencyBalances) {
  const configuredCurrency = normalizeCurrency(
    account && account.currency,
    getWorkbookBaseCurrency(workbook)
  );
  const postingCurrencies = Object.keys(currencyBalances || {})
    .map((currency) => normalizeCurrency(currency))
    .filter(Boolean)
    .sort();
  const mismatched = postingCurrencies.some((currency) => currency !== configuredCurrency);
  return {
    configuredCurrency,
    postingCurrencies,
    mismatched,
    mixed: postingCurrencies.length > 1,
    trustworthy: !mismatched && postingCurrencies.length <= 1
  };
}

function collectSnapshot(workbook, asOfDate, native = false) {
  return collectBalances(workbook, asOfDate, {
    amountField: 'baseAmount',
    native,
    valuation: true,
    byCurrency: true
  });
}

function getTrustedBaseBalanceSnapshot(workbook, historical, valuation, nativeByCurrency) {
  const balances = Object.create(null);
  const currencyIntegrityAccountIds = [];
  (workbook && workbook.accounts ? workbook.accounts : []).forEach((account) => {
    const integrity = getCurrencyIntegrityFromBuckets(
      workbook,
      account,
      nativeByCurrency[account.id]
    );
    const hasCurrencyIntegrityIssue = !!(
      account &&
      (account.group === 'asset' || account.group === 'liability') &&
      !integrity.trustworthy
    );
    if (hasCurrencyIntegrityIssue) currencyIntegrityAccountIds.push(account.id);
    balances[account.id] = roundMoney(
      hasCurrencyIntegrityIssue
        ? Number(historical[account.id]) || 0
        : Number(valuation[account.id]) || 0
    );
  });
  return {
    balances: { ...balances },
    currencyIntegrityAccountIds,
    historical,
    valuation,
    nativeByCurrency
  };
}

export function getLedgerTrustedBaseBalancesAsOf(workbook, asOfDate = '') {
  const { amounts, valuation, nativeByCurrency } = collectSnapshot(workbook, asOfDate);
  return getTrustedBaseBalanceSnapshot(workbook, amounts, valuation, nativeByCurrency).balances;
}

export function getLedgerTrustedBaseBalances(workbook) {
  return getLedgerTrustedBaseBalancesAsOf(workbook, '');
}

export function getLedgerDisplayBalancesAsOf(workbook, asOfDate = '') {
  const { amounts, valuation, nativeByCurrency } = collectSnapshot(workbook, asOfDate);
  return getDisplayBalances(workbook, amounts, valuation, nativeByCurrency);
}

function getDisplayBalances(workbook, historical, valuation, nativeByCurrency) {
  const baseCurrency = getWorkbookBaseCurrency(workbook);
  const balances = Object.create(null);
  const currencies = Object.create(null);
  const mixedCurrencyAccountIds = [];
  const currencyIntegrityAccountIds = [];
  (workbook && workbook.accounts ? workbook.accounts : []).forEach((account) => {
    const currencyBalances = nativeByCurrency[account.id] || {};
    const integrity = getCurrencyIntegrityFromBuckets(workbook, account, currencyBalances);
    const postingCurrencies = integrity.postingCurrencies;
    const hasCurrencyIntegrityIssue = !!(
      account &&
      (account.group === 'asset' || account.group === 'liability') &&
      !integrity.trustworthy
    );
    if (hasCurrencyIntegrityIssue) {
      currencyIntegrityAccountIds.push(account.id);
      if (integrity.mixed) mixedCurrencyAccountIds.push(account.id);
      currencies[account.id] = baseCurrency;
      balances[account.id] = roundMoney(historical[account.id] || 0);
      return;
    }
    if (postingCurrencies.length === 1) {
      currencies[account.id] = postingCurrencies[0];
      balances[account.id] = roundMoney(currencyBalances[postingCurrencies[0]] || 0);
      return;
    }
    if (postingCurrencies.length > 1) {
      currencies[account.id] = baseCurrency;
      balances[account.id] = roundMoney(valuation[account.id] || 0);
      return;
    }
    currencies[account.id] = normalizeCurrency(account && account.currency, baseCurrency);
    balances[account.id] = 0;
  });
  return {
    balances: { ...balances },
    currencies: { ...currencies },
    nativeByCurrency,
    mixedCurrencyAccountIds,
    currencyIntegrityAccountIds
  };
}

export function getAccountBalanceSnapshotAsOf(workbook, asOfDate = '') {
  const { amounts, native, valuation, nativeByCurrency } = collectSnapshot(
    workbook,
    asOfDate,
    true
  );
  const trustedBase = getTrustedBaseBalanceSnapshot(workbook, amounts, valuation, nativeByCurrency);
  const display = getDisplayBalances(
    workbook,
    trustedBase.historical,
    trustedBase.valuation,
    trustedBase.nativeByCurrency
  );
  return {
    historical: trustedBase.historical,
    native,
    valuation: trustedBase.valuation,
    trustedBase: trustedBase.balances,
    display: display.balances,
    displayCurrency: display.currencies,
    nativeByCurrency: display.nativeByCurrency,
    mixedCurrencyAccountIds: display.mixedCurrencyAccountIds,
    currencyIntegrityAccountIds: display.currencyIntegrityAccountIds
  };
}

export function getAccountBaseBalanceAsOf(workbook, accountId, asOfDate = '') {
  return getLedgerHistoricalBalancesAsOf(workbook, asOfDate)[accountId] || 0;
}

export function getAssetLiabilityTotalsAsOf(workbook, asOfDate = '') {
  const balances = getLedgerTrustedBaseBalancesAsOf(workbook, asOfDate);
  const accounts = workbook && workbook.accounts ? workbook.accounts : [];
  // Overdrawn assets and credit balances on liabilities still affect net position.
  const assets = accounts
    .filter((account) => account.group === 'asset')
    .reduce((sum, account) => roundMoney(sum + (balances[account.id] || 0)), 0);
  const liabilities = accounts
    .filter((account) => account.group === 'liability')
    .reduce((sum, account) => roundMoney(sum + (balances[account.id] || 0)), 0);
  return {
    assets,
    liabilities,
    netWorth: roundMoney(assets - liabilities)
  };
}
