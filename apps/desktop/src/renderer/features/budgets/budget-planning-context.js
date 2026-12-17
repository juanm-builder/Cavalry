import {
  buildTransactionRows,
  getRecurringAmountConversion,
  getRecurringOccurrenceDatesForMonth,
  getSheetPlanSources,
  roundMoney
} from '@cavalry/finance-core';
import {
  getRecurringItemForMonth,
  normalizeRecurringDateKey
} from '@cavalry/finance-core/application/recurring/recurring-schedule.js';
import { categoryRows } from '../assistant/cavalry-assistant-category-allocations.js';
import { asArray } from '../assistant/cavalry-assistant-tool-definitions.js';

const FLOW_METRIC = new Map([
  ['inflow', 'income'],
  ['expense', 'expense'],
  ['savings', 'savings'],
  ['debt', 'debt']
]);

function emptyTotals() {
  return { income: 0, expense: 0, savings: 0, debt: 0 };
}

function addAmount(totals, metric, amount) {
  totals[metric] = roundMoney(totals[metric] + amount);
}

function scheduledBills(workbook, month) {
  return asArray(workbook.recurringItems).flatMap((source) => {
    const dueDates = getRecurringOccurrenceDatesForMonth(source, month);
    if (!dueDates.length) return [];
    const item = getRecurringItemForMonth(source, month);
    const conversion = getRecurringAmountConversion(workbook, item.amount, item.currency);
    return [
      {
        id: item.id,
        name: item.name,
        categoryId: item.categoryId,
        dueDates,
        amountPerOccurrence: conversion.nativeAmount,
        currency: conversion.sourceCurrency,
        scheduledBaseTotal: conversion.resolved
          ? roundMoney(conversion.amount * dueDates.length)
          : null,
        ...(conversion.warning ? { warning: conversion.warning } : {})
      }
    ];
  });
}

// Use ledger contributions for recorded flows, and the recurring schedule for expected charges.
// A December 1 transaction belongs in December actuals, never in its historical monthly average.
export function buildBudgetPlanningContext(workbook, range, sheet, asOfDate, toolCallId) {
  const categoryNames = new Map(
    asArray(workbook.categories).map((category) => [category.id, category])
  );
  const months = new Map();
  const categories = new Map();
  const historyTotals = emptyTotals();
  const targetActuals = emptyTotals();
  const currentMonthActuals = emptyTotals();
  const currentMonth = asOfDate.slice(0, 7);
  const sourceRefs = [];
  const coverage = {
    workbookTransactionCount: asArray(workbook.transactions).length,
    historyFlowCount: 0,
    targetFlowCount: 0,
    unresolvedCount: 0,
    invalidDateCount: 0,
    outsidePeriodCount: 0,
    nonBudgetFlowCount: 0,
    firstHistoryDate: '',
    lastHistoryDate: ''
  };
  for (const row of buildTransactionRows(workbook)) {
    if (!normalizeRecurringDateKey(row.date)) {
      coverage.invalidDateCount++;
      continue;
    }
    if (row.date > range.end || row.date > asOfDate) {
      coverage.outsidePeriodCount++;
      continue;
    }
    if (row.hasMissingReference || !row.contributions.resolved) {
      coverage.unresolvedCount++;
      continue;
    }
    const metric = FLOW_METRIC.get(row.flowKind);
    if (!metric) {
      coverage.nonBudgetFlowCount++;
      continue;
    }
    const month = row.date.slice(0, 7);
    const amount = row.contributions.metrics[metric];
    sourceRefs.push('transaction:' + encodeURIComponent(row.id));
    if (month === range.monthKey) {
      addAmount(targetActuals, metric, amount);

      coverage.targetFlowCount++;
    } else if (month === currentMonth) {
      addAmount(currentMonthActuals, metric, amount);
    } else {
      const totals = months.get(month) || emptyTotals();
      addAmount(totals, metric, amount);
      months.set(month, totals);
      addAmount(historyTotals, metric, amount);

      coverage.historyFlowCount++;
      if (!coverage.firstHistoryDate || row.date < coverage.firstHistoryDate)
        coverage.firstHistoryDate = row.date;
      if (row.date > coverage.lastHistoryDate) coverage.lastHistoryDate = row.date;
    }
    for (const part of categoryRows(row, categoryNames)) {
      const key = JSON.stringify([part.categoryId, metric]);
      const category = categories.get(key) || {
        categoryId: part.categoryId || null,
        name: part.categoryLabel,
        type: metric,
        historyTotal: 0,
        activeHistoryMonths: new Set(),
        currentMonthActual: 0,
        targetActual: 0
      };

      const categoryAmount = part.contributions.metrics[metric];
      if (month === range.monthKey)
        category.targetActual = roundMoney(category.targetActual + categoryAmount);
      else if (month === currentMonth)
        category.currentMonthActual = roundMoney(category.currentMonthActual + categoryAmount);
      else {
        category.historyTotal = roundMoney(category.historyTotal + categoryAmount);
        category.activeHistoryMonths.add(month);
      }
      categories.set(key, category);
    }
  }

  const modelSheet = sheet || { monthKey: range.monthKey, monthIndex: range.monthIndex };
  const plan = getSheetPlanSources(workbook, modelSheet);
  const monthCount = months.size;
  const evidenceId = 'budget-planning-' + (toolCallId || range.monthKey);
  return {
    data: {
      month: range.monthKey,
      asOfDate,
      currency: workbook.currency,
      coverage,
      history: {
        monthsWithRecordedFlows: monthCount,
        totals: historyTotals,
        monthlyAverage: monthCount
          ? Object.fromEntries(
              Object.entries(historyTotals).map(([metric, total]) => [
                metric,
                roundMoney(total / monthCount)
              ])
            )
          : null,
        recentMonths: [...months.keys()]
          .sort()
          .slice(-12)
          .map((month) => ({ month, ...months.get(month) })),
        basis:
          'Averages include all past calendar months with recorded budget flows before the target and before the current month. Missing months have unknown activity. The earliest recorded month may be partial.'
      },
      categories: [...categories.values()]
        .map(({ activeHistoryMonths, ...row }) => ({
          ...row,
          activeHistoryMonths: activeHistoryMonths.size,
          averagePerHistoryMonth: monthCount ? roundMoney(row.historyTotal / monthCount) : null
        }))
        .sort((a, b) => Math.abs(b.historyTotal) - Math.abs(a.historyTotal)),
      ...(currentMonth < range.monthKey
        ? { currentMonthToDate: { month: currentMonth, ...currentMonthActuals } }
        : {}),
      target: {
        postedActuals: targetActuals,
        hasSavedSheet: Boolean(sheet),
        savedPlans: Object.entries(plan.manualByCategory).map(([categoryId, amount]) => ({
          categoryId,
          category: categoryNames.get(categoryId)?.name || 'Missing category',
          type: categoryNames.get(categoryId)?.type || '',
          amount
        })),
        unresolvedPlanLines: plan.unresolvedManualItems,
        scheduledBills: scheduledBills(workbook, range.monthKey),
        scheduleMeaning:
          'Scheduled amounts can already be included in category spending and saved plans. Avoid counting them twice.'
      },
      evidenceSets: [
        {
          id: evidenceId,
          kind: 'transaction',
          label: 'Recorded flows used for budget planning',
          calculation: {
            operation: 'budget_planning_flows',
            month: range.monthKey,
            transactionCount: sourceRefs.length
          }
        }
      ]
    },
    referenceData: {
      evidenceSets: [{ id: evidenceId, kind: 'transaction', source_refs: sourceRefs }]
    }
  };
}
