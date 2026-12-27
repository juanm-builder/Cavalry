export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function normalizeCurrency(value) {
  return (
    String(value || 'PHP')
      .trim()
      .toUpperCase() || 'PHP'
  );
}

export function formatMoney(value, currency = 'PHP') {
  try {
    return new Intl.NumberFormat('en-PH', {
      style: 'currency',
      currency: normalizeCurrency(currency),
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    }).format(Number(value) || 0);
  } catch (_error) {
    return `${(Number(value) || 0).toFixed(2)} ${normalizeCurrency(currency)}`;
  }
}

export function formatCategoryAmount(row, currency) {
  const sign = row?.amountTone === 'good' ? '+' : row?.amountTone === 'bad' ? '−' : '';
  return sign + formatMoney(Math.abs(Number(row?.spent) || 0), currency);
}

export function formatPercent(value) {
  const number = Number(value) || 0;
  return `${Number.isInteger(number) ? number : number.toFixed(1)}%`;
}

const categoryOrder = ['Expense', 'Income', 'Savings', 'Debt'];
export function categoryTypeOrder(label) {
  const order = categoryOrder.indexOf(label);
  return order < 0 ? categoryOrder.length : order;
}
export function compareCategoryActivity(left, right) {
  return (
    categoryTypeOrder(left.typeLabel) - categoryTypeOrder(right.typeLabel) ||
    right.spent - left.spent ||
    left.name.localeCompare(right.name)
  );
}
