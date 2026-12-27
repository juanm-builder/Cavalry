// Periods use workbook dates. Work in UTC so changing clocks cannot skip a day.
const dayMs = 86400000;
const months =
  'January February March April May June July August September October November December'.split(
    ' '
  );
const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayKey = (time) => new Date(time).toISOString().slice(0, 10);
export const monthName = (key) => months[Number(key.slice(5, 7)) - 1];
export const shortDate = (key) => monthName(key).slice(0, 3) + ' ' + Number(key.slice(8));
const year = (key) => key.slice(0, 4);

export function rangeLabel(start, end, withYear = true) {
  const crossYear = year(start) !== year(end);
  const from = shortDate(start) + (crossYear ? ', ' + year(start) : '');
  const to =
    start === end
      ? ''
      : start.slice(0, 7) === end.slice(0, 7)
        ? '–' + Number(end.slice(8))
        : ' – ' + shortDate(end);
  return from + to + (withYear || crossYear ? ', ' + year(end) : '');
}

// Sum displayed monetary values in hundredths. Leg balances, FX conversions and
// expense allocations are supplied by finance-core, never inferred from labels.
export function sum(rows, read) {
  return rows.reduce((total, row) => total + Math.round(read(row) * 100), 0) / 100;
}
export function percent(part, total) {
  if (total <= 0) return '—';
  const ratio = (part / total) * 100;
  return ratio > 0 && ratio < 0.1 ? '<0.1%' : ratio.toFixed(1) + '%';
}

function dates(period, end) {
  const time = Date.parse(end);
  const date = new Date(time);
  const y = date.getUTCFullYear();
  const start =
    period === 'yearly'
      ? year(end) + '-01-01'
      : period === 'monthly'
        ? end.slice(0, 7) + '-01'
        : dayKey(time - ((date.getUTCDay() + 6) % 7) * dayMs);
  const title =
    period === 'yearly'
      ? year(end) + ' to date'
      : period === 'monthly'
        ? monthName(end) + ' ' + year(end)
        : rangeLabel(start, end);
  const buckets = [];
  if (period === 'yearly') {
    for (let m = 0; m <= date.getUTCMonth(); m++) {
      const first = dayKey(Date.UTC(y, m, 1));
      const last = m === date.getUTCMonth() ? end : dayKey(Date.UTC(y, m + 1, 0));
      buckets.push({
        key: first.slice(0, 7),
        start: first,
        end: last,
        tick: months[m].slice(0, 3),
        label: months[m] + ' ' + y
      });
    }
  } else {
    for (let t = Date.parse(start); t <= time; t += dayMs) {
      const key = dayKey(t);
      const tick =
        period === 'weekly'
          ? weekdays[new Date(t).getUTCDay()]
          : t === Date.parse(start)
            ? shortDate(key)
            : String(new Date(t).getUTCDate());
      buckets.push({ key, start: key, end: key, tick, label: shortDate(key) + ', ' + year(key) });
    }
  }
  return { start, end, title, buckets };
}

export function dashboardPeriod(activity, period) {
  const { start, end, title, buckets } = dates(period, activity.asOfDate);
  const transactions = activity.transactions.filter((t) => t.date >= start && t.date <= end);
  const categoryMap = new Map();
  const byDate = new Map(buckets.map((b) => [b.key, []]));
  for (const t of transactions) {
    byDate.get(period === 'yearly' ? t.date.slice(0, 7) : t.date).push(t);
    for (const { id, name, amount } of t.spending) {
      if (!categoryMap.has(id)) categoryMap.set(id, { id, name, rows: [] });
      categoryMap.get(id).rows.push({ transaction: t, value: -amount });
    }
  }
  const categories = Array.from(categoryMap.values(), (c) => ({
    ...c,
    total: sum(c.rows, (row) => -row.value)
  })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
  let running = 0;
  const points = buckets.map((bucket) => {
    const rows = byDate.get(bucket.key);
    const inflow = sum(rows, (t) => Math.max(0, t.cashFlow));
    const outflow = sum(rows, (t) => Math.max(0, -t.cashFlow));
    const net = sum(rows, (t) => t.cashFlow);
    running = Math.round((running + net) * 100) / 100;
    return { ...bucket, inflow, outflow, net, running, count: rows.length };
  });
  return {
    start,
    end,
    title,
    period,
    transactions,
    points,
    categories,
    total: sum(categories, (c) => c.total),
    inflow: sum(points, (p) => p.inflow),
    outflow: sum(points, (p) => p.outflow),
    net: running
  };
}

export const isDebt = (a) => a.group === 'liability';
export const isOpening = (t) => t.eventKind === 'opening_balance' || t.kind === 'opening_balance';

export function dashboardAccounts(activity) {
  const byId = new Map(activity.accounts.map((a) => [a.id, { ...a, rows: [] }]));
  for (const transaction of activity.transactions) {
    for (const leg of transaction.legs) {
      const a = byId.get(leg.accountId);
      if (a) a.rows.push({ transaction, value: isDebt(a) ? -leg.change : leg.change, leg });
    }
  }
  const accounts = [...byId.values()].sort(
    (a, b) => Math.abs(b.baseBalance) - Math.abs(a.baseBalance) || a.name.localeCompare(b.name)
  );
  const assets = accounts.filter((a) => !isDebt(a) && a.baseBalance !== 0);
  const debts = accounts.filter((a) => isDebt(a) && a.baseBalance !== 0);
  const other = assets.slice(6);
  return {
    byId,
    accounts,
    assets: assets.slice(0, 6),
    debts,
    other,
    otherTotal: sum(other, (a) => a.baseBalance)
  };
}

export function closingBalance(account, end) {
  // Rows are newest first, including the existing workbook order for ties.
  const last = account.rows.find((row) => row.transaction.date <= end);
  if (last) return last.leg.balanceAfter;
  const first = account.rows.at(-1);
  return first
    ? Math.round((first.leg.balanceAfter - first.leg.change) * 100) / 100
    : account.balance;
}

export const inPeriod = (row, range) =>
  row.transaction.date >= range.start && row.transaction.date <= range.end;

export function accountSummary(account, rows, end) {
  const first = rows.at(-1);
  const opens = first && isOpening(first.transaction);
  const changes = opens ? rows.slice(0, -1) : rows;
  const closing = closingBalance(account, end);
  const opening = first
    ? Math.round((first.leg.balanceAfter - (opens ? 0 : first.leg.change)) * 100) / 100
    : closing;
  return {
    opening,
    closing,
    date: opens ? first.transaction.date : null,
    added: sum(changes, (r) => Math.max(0, r.leg.change)),
    deducted: sum(changes, (r) => Math.min(0, r.leg.change))
  };
}
