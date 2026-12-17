// Older Cavalry builds can open workbooks produced by versions with split purchases.
// Use the newer ledger reader when available. Older builds read the actual posted
// debit for each split, so no second implementation of the FX allocation rules is needed.
import * as ledger from '@cavalry/finance-core/domain/ledger/transaction-contributions.js';

const getCategoryContribution = Reflect.get(ledger, 'getCategoryContribution');

export function categoryRows(row, categoryById) {
  const transaction = row.transaction;
  const splits = transaction?.categorySplits;
  if (!Array.isArray(splits) || !splits.length) return [row];
  const allocations = splits.map((split, index) => {
    const categoryId = split?.categoryId;
    const category = categoryById.get(categoryId);
    const debit = transaction.lines?.[index];
    const postingAccounts = [
      category?.linkedAccountId,
      ...(Array.isArray(category?.previousLinkedAccountIds)
        ? category.previousLinkedAccountIds
        : [])
    ].filter(Boolean);
    if (
      !category ||
      debit?.direction !== 'debit' ||
      !postingAccounts.includes(debit.accountId) ||
      !Number.isFinite(debit.baseAmount) ||
      debit.baseAmount < 0 ||
      !Number.isFinite(split.amount) ||
      split.amount <= 0 ||
      debit.amount !== split.amount
    )
      return null;
    let share;
    if (getCategoryContribution) {
      share = getCategoryContribution(transaction, row.contributions, categoryId);
    } else {
      const metrics = Object.fromEntries(
        Object.entries(row.contributions.metrics).map(([metric, value]) => [
          metric,
          Math.sign(value) * debit.baseAmount
        ])
      );
      share = {
        ...row.contributions,
        categoryId,
        nativeAmount: debit.amount,
        baseAmount: debit.baseAmount,
        signedBaseAmount: Math.sign(row.signedBaseAmount) * debit.baseAmount,
        metrics
      };
    }
    return (
      share && {
        ...row,
        category,
        categoryId,
        categoryLabel: category.name,
        amount: share.nativeAmount,
        baseAmount: share.baseAmount,
        signedBaseAmount: share.signedBaseAmount,
        contributions: share
      }
    );
  });
  if (
    allocations.some((part) => !part) ||
    new Set(splits.map((part) => part?.categoryId)).size !== splits.length ||
    allocations.reduce((sum, part) => sum + Math.round(part.baseAmount * 100), 0) !==
      Math.round(row.baseAmount * 100)
  ) {
    return [{ ...row, categoryId: '', categoryLabel: 'Unresolved split categories' }];
  }
  return allocations;
}
