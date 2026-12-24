import { normalizeDateKey, roundMoney, validateLedgerInvariants } from '@cavalry/finance-core';

const rows = (value) => (Array.isArray(value) ? value.filter(Boolean) : []);
const byId = (items) => new Map(rows(items).map((row) => [row.id, row]));
const cents = (value) => Math.round(roundMoney(Number(value) || 0) * 100);

// Patches can be conflict-free but still remove a dependency used by a later,
// unrelated row. Compare by owner and target, including repeated failures and
// the amount of any excess allocation, so old issues don't block recovery.
function problems(book) {
  const found = new Map();
  const issue = (parts, weight = 1) => {
    const key = JSON.stringify(parts);
    found.set(key, (found.get(key) || 0) + weight);
  };
  const integrity = validateLedgerInvariants(book);
  for (const error of integrity.errors) issue(['ledger', error.code, error.detail, error.message]);
  for (const warning of integrity.warnings) {
    if (warning.code === 'account_posting_currency_mismatch') issue(['currency', warning.detail]);
  }
  const accounts = byId(book.accounts);
  const categories = byId(book.categories);
  const parties = byId(book.counterparties);
  const trackers = byId(book.recurringItems);
  const transactions = byId(book.transactions);
  const buckets = byId(book.plannerBuckets);
  const check = (owner, kind, id, targets) => {
    if (id && !targets.has(id)) issue([...owner, kind, id]);
  };
  const references = (owner, row) => {
    check(owner, 'account', row.accountId, accounts);
    check(owner, 'category', row.categoryId, categories);
    check(owner, 'counterparty', row.counterpartyId, parties);
    check(owner, 'tracker', row.recurringItemId, trackers);
  };
  for (const category of categories.values()) {
    const owner = ['category', category.id];
    check(owner, 'account', category.linkedAccountId, accounts);
    check(owner, 'bucket', category.plannerBucketId, buckets);
    for (const id of rows(category.previousLinkedAccountIds))
      check(owner, 'previous', id, accounts);
  }
  for (const item of trackers.values()) {
    references(['tracker', item.id], item);
    for (const key of ['scheduleChanges', 'monthOverrides']) {
      for (const [month, patch] of Object.entries(item[key] || {})) {
        if (patch) references(['tracker', item.id, key, month], patch);
      }
    }
  }
  for (const sheet of rows(book.sheets)) {
    for (const key of ['budgets', 'budgetLineItems', 'entries']) {
      for (const line of rows(sheet[key])) {
        const owner = [key, sheet.id, line.id || line.categoryId];
        references(owner, line);
        check(owner, 'posting', line.transactionId, transactions);
      }
    }
  }
  for (const tx of transactions.values()) {
    const owner = ['transaction', tx.id];
    references(owner, tx);
    if (
      tx.recurringOccurrenceDate &&
      (!tx.recurringItemId || !normalizeDateKey(tx.recurringOccurrenceDate))
    )
      issue([...owner, 'occurrence', tx.recurringOccurrenceDate]);
    for (const split of rows(tx.categorySplits))
      check(owner, 'split', split.categoryId, categories);
    for (const line of rows(tx.lines)) check(owner, 'posting', line.accountId, accounts);
  }
  // A direct transaction link and its explicit reconciliation describe a
  // single payment. Only sum the matched allocations, never the link twice.
  const allocated = new Map();
  for (const record of rows(book.recurringReconciliations)) {
    if (record.decision !== 'matched') continue;
    const { transactionId, recurringItemId, occurrenceDate, allocatedBaseAmount } = record;
    const owner = ['match', record.id, transactionId, recurringItemId, occurrenceDate];
    const tx = transactions.get(transactionId);
    if (!tx) issue([...owner, 'missing_posting']);
    if (!trackers.has(recurringItemId)) issue([...owner, 'missing_tracker']);
    if (!normalizeDateKey(occurrenceDate)) issue([...owner, 'occurrence']);
    if (!tx) continue;
    if (
      tx.recurringItemId &&
      (tx.recurringItemId !== recurringItemId ||
        (tx.recurringOccurrenceDate && tx.recurringOccurrenceDate !== occurrenceDate))
    )
      issue([...owner, 'different_link']);
    if (!Number.isFinite(Number(allocatedBaseAmount)) || Number(allocatedBaseAmount) < 0)
      issue([...owner, 'invalid_allocation']);
    else
      allocated.set(
        transactionId,
        (allocated.get(transactionId) || 0) + cents(allocatedBaseAmount)
      );
  }
  for (const [id, total] of allocated) {
    const excess = total - cents(transactions.get(id).baseAmount);
    if (excess > 0) issue(['overallocated', id], excess);
  }
  return found;
}

export function introducesBrokenLinks(before, after) {
  if (!before || !after || before.id !== after.id) return true;
  const fresh = problems(after);
  if (!fresh.size) return false;
  const existing = problems(before);
  for (const [key, count] of fresh) if (count > (existing.get(key) || 0)) return true;
  return false;
}
