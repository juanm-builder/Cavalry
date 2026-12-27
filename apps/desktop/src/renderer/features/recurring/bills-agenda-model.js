import {
  buildBillsRouteViewModel,
  billInAgenda,
  billPaymentActivity,
  getRecurringOccurrencesForSheet,
  RECURRING_RECONCILIATION_DEFAULTS,
  roundMoney
} from '@cavalry/finance-core';
import { BILLS_AGENDA_DAYS } from './bills-agenda-options.js';
import {
  asArray,
  asString,
  normalizeDateKey,
  addDaysToDate,
  addMonthsToDate,
  getSheetMonthKey,
  formatMoney
} from './bills-model-values.js';

// The screen shows paid amounts as of today. A future entry can already have a
// saved match, so remove both from scoring but keep a way to inspect its link.
export function billPaymentsAsOf(workbook, today) {
  const entries = asArray(workbook.transactions);
  const transactions = entries.filter((entry) => entry.date <= today);
  const nextPayment = new Map();
  if (transactions.length === entries.length) return { workbook, nextPayment };

  const key = (item, date) => item + ':' + date;
  const future = new Map();
  for (const entry of entries) {
    if (entry.date <= today) continue;
    const date = entry.recurringOccurrenceDate || entry.recurringOccurrenceId?.split(':').at(-2);
    const links = new Set();
    if (entry.recurringItemId && date) links.add(key(entry.recurringItemId, date));
    future.set(entry.id, { entry, links });
  }
  const recurringReconciliations = [];
  for (const record of asArray(workbook.recurringReconciliations)) {
    const pending = future.get(record.transactionId);
    if (!pending) {
      recurringReconciliations.push(record);
      continue;
    }
    const occurrence = key(record.recurringItemId, record.occurrenceDate);
    if (record.decision === 'matched') pending.links.add(occurrence);
    if (record.decision === 'rejected') pending.links.delete(occurrence);
  }
  for (const { entry, links } of future.values()) {
    for (const occurrence of links) {
      const existing = nextPayment.get(occurrence);
      if (!existing || entry.date < existing.date) {
        nextPayment.set(occurrence, { id: entry.id, date: entry.date });
      }
    }
  }
  return { workbook: { ...workbook, transactions, recurringReconciliations }, nextPayment };
}

export function billsView(state) {
  return state.view === 'month' || (state.view !== 'agenda' && asString(state.sheetId))
    ? 'month'
    : 'agenda';
}

// The agenda spans the year boundary even if next year's budget sheets don't
// exist yet. A projected month has no sheet id and cannot accept a payment.
export function occurrenceWindow(workbook, sheet, today, includeAgenda) {
  const selectedMonth = getSheetMonthKey(workbook, sheet, today);
  const selected = getRecurringOccurrencesForSheet(workbook, { monthKey: selectedMonth });
  if (!includeAgenda && !selected.length) return { occurrences: [], allOccurrences: [] };
  const sheets = new Map(
    asArray(workbook.sheets).map((s) => [getSheetMonthKey(workbook, s, today), s])
  );
  sheets.set(selectedMonth, sheet);
  const first = today.slice(0, 7) + '-01';
  const last = addDaysToDate(today, Math.max(...BILLS_AGENDA_DAYS));
  const earliest = addDaysToDate(first, -RECURRING_RECONCILIATION_DEFAULTS.afterDays);
  const linkedDates = new Set();
  if (includeAgenda) {
    const startMonth = earliest.slice(0, 7) + '-01';
    for (let cursor = startMonth; cursor && cursor <= last; cursor = addMonthsToDate(cursor, 1)) {
      const monthKey = cursor.slice(0, 7);
      if (!sheets.has(monthKey)) sheets.set(monthKey, { monthKey });
    }
    // Explicit links can fall outside the normal reconciliation date window.
    const addLinkedDate = (value) => {
      const date = normalizeDateKey(value);
      if (!date) return;
      linkedDates.add(date);
      const monthKey = date.slice(0, 7);
      if (!sheets.has(monthKey)) sheets.set(monthKey, { monthKey });
    };
    const recordedIds = new Set();
    for (const transaction of asArray(workbook.transactions)) {
      if (!transaction?.date || transaction.date < first || transaction.date > today) continue;
      recordedIds.add(transaction.id);
      if (transaction.recurringItemId) {
        addLinkedDate(
          transaction.recurringOccurrenceDate ||
            asString(transaction.recurringOccurrenceId).split(':').at(-2)
        );
      }
    }
    for (const record of asArray(workbook.recurringReconciliations)) {
      if (record?.decision === 'matched' && recordedIds.has(record.transactionId))
        addLinkedDate(record.occurrenceDate);
    }
  }
  const allOccurrences = Array.from(sheets.keys()).flatMap((monthKey) =>
    monthKey === selectedMonth ? selected : getRecurringOccurrencesForSheet(workbook, { monthKey })
  );
  const occurrences = allOccurrences.filter(
    ({ dueDate }) =>
      dueDate.startsWith(selectedMonth) ||
      (includeAgenda && ((dueDate >= earliest && dueDate <= last) || linkedDates.has(dueDate)))
  );
  return { occurrences, allOccurrences, sheets };
}

export function recordedValues(result, currency, today) {
  const activity = billPaymentActivity(result, today);
  return activity
    ? { ...activity, recordedAmountCopy: formatMoney(activity.recordedAmount, currency) }
    : {};
}

export function buildAgenda(base, state, days, currency) {
  const today = base.today;
  const startDate = addDaysToDate(today, 1);
  const endDate = addDaysToDate(today, days);
  const inWindow = asArray(base.agendaRows).filter((row) => billInAgenda(row, today, endDate));
  const { rows, filters, pagination, viewSummary } = buildBillsRouteViewModel(inWindow, {
    ...state,
    includeDueInReview: true,
    today
  });
  const review = [];
  const upcoming = [];
  const recorded = [];
  for (const row of rows) {
    if (row.status === 'Paid') recorded.push(row);
    else if (row.status === 'Upcoming' && row.dueDate > today) upcoming.push(row);
    else review.push(row);
  }
  // Keep partials in the review list once. Include just their posted
  // amounts in the history total and show that part of the total separately.
  const partials = review.filter(
    (row) => row.status === 'Partial' && row.baseAmountVerified && row.recordedAmount > 0
  );
  if (filters.sort === 'dueDate') {
    recorded.sort((a, b) => b.recordedDate.localeCompare(a.recordedDate));
  }
  // Page after grouping so that a past charge on the first calendar day
  // cannot push an outstanding bill onto a later page. Totals span pages.
  const { startIndex, rowsPerPage } = pagination;
  const page = (group, offset) =>
    group.slice(Math.max(0, startIndex - offset), Math.max(0, startIndex + rowsPerPage - offset));
  const total = (group, key) =>
    formatMoney(
      roundMoney(
        group.reduce((amount, row) => amount + (row.baseAmountVerified ? row[key] : 0), 0)
      ),
      currency
    );
  return {
    days,
    startDate,
    endDate,
    reviewRows: page(review, 0),
    upcomingRows: page(upcoming, review.length),
    recordedRows: page(recorded, review.length + upcoming.length),
    reviewCount: review.length,
    upcomingCount: upcoming.length,
    recordedCount: recorded.length,
    excessCount: recorded.filter((row) => row.excessAmount > 0).length,
    upcomingTotalCopy: total(upcoming, 'amount'),
    recordedTotalCopy: total([...recorded, ...partials], 'recordedAmount'),
    partialCount: partials.length,
    partialTotalCopy: total(partials, 'recordedAmount'),
    unresolvedFxCount: viewSummary.unresolvedFxCount,
    pagination: { ...pagination, visible: pagination.totalPages > 1, rowCount: rows.length }
  };
}
