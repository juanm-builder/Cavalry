import { getStoredCategorySplitIssue } from './category-splits.js';
import { roundMoney } from '../money.js';

export function isTransactionBalanced(transaction) {
  const lines = transaction?.lines;
  if (!Array.isArray(lines) || lines.length < 2) return false;
  let debitBase = 0;
  let creditBase = 0;
  let debits = 0;
  for (const line of lines) {
    if (line?.baseAmount == null || line.baseAmount === '') return false;
    const amount = Number(line.baseAmount);
    if (!Number.isFinite(amount)) return false;
    if (line.direction === 'debit') {
      debitBase += amount;
      debits += 1;
    } else if (line.direction === 'credit') {
      creditBase += amount;
    } else return false;
  }
  // A one-cent difference can be represented as slightly less than 0.01.
  return (
    debits > 0 &&
    debits < lines.length &&
    Number.isFinite(debitBase) &&
    Number.isFinite(creditBase) &&
    roundMoney(debitBase) === roundMoney(creditBase)
  );
}

export function validateLedgerWorkbook(workbook) {
  const errors = [];
  const accountIds = new Set(
    (workbook && workbook.accounts ? workbook.accounts : []).map((account) => account.id)
  );
  const categoryIds = new Set(
    (workbook && workbook.categories ? workbook.categories : []).map((category) => category.id)
  );
  const transactionIds = new Set();
  (workbook && workbook.transactions ? workbook.transactions : []).forEach((transaction) => {
    if (transactionIds.has(transaction.id)) {
      errors.push('duplicate transaction');
    }
    transactionIds.add(transaction.id);
    if (!transaction.lines || transaction.lines.length < 2) {
      errors.push('too few lines');
    }
    if (!isTransactionBalanced(transaction)) {
      errors.push('unbalanced transaction');
    }
    const splitIssue = getStoredCategorySplitIssue(workbook, transaction);
    if (splitIssue) errors.push(splitIssue.message);
    if (transaction.categoryId && !categoryIds.has(transaction.categoryId)) {
      errors.push('missing category');
    }
    (transaction.lines || []).forEach((line) => {
      if (!accountIds.has(line.accountId)) {
        errors.push('missing account');
      }
    });
  });
  return errors;
}
