// Use the same funding/receiving line for exports and import duplicate checks.
export function getCsvPrimaryAccountId(transaction, accountsById) {
  const direct = String(transaction?.primaryAccountId || '').trim();
  if (direct && accountsById.has(direct)) return direct;

  const template = transaction?.template;
  const refund = template === 'merchant_refund';
  const direction = refund || template === 'income_received' ? 'debit' : 'credit';
  const group = template === 'expense_charged' ? 'liability' : 'asset';
  const lines = Array.isArray(transaction?.lines) ? transaction.lines : [];
  const line = lines.find((item) => {
    if (item?.direction !== direction) return false;
    const account = accountsById.get(String(item.accountId || '').trim());
    return account?.group === group || (refund && account?.group === 'liability');
  });
  return String(line?.accountId || '').trim();
}
