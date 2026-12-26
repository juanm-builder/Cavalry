import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
import {
  makeIncomeAndExpenseWorkbook,
  makeMinimalWorkbook
} from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { DashboardRoute } from '../../src/renderer/features/dashboard/DashboardRoute.jsx';
import { buildDashboardRouteModel } from '../../src/renderer/features/dashboard/dashboard-route-model.js';
import { dashboardPeriod } from '../../src/renderer/features/dashboard/dashboard-activity.js';

function renderRoute(workbook, layout) {
  const model = buildDashboardRouteModel(workbook, { layout }, { currentDate: '2026-06-15' });
  return renderToStaticMarkup(React.createElement(DashboardRoute, { model }));
}
describe('DashboardRoute', () => {
  it('renders the year to date through the injected clock and keeps global navigation outside the route', () => {
    const html = renderRoute(makeIncomeAndExpenseWorkbook());
    for (const text of [
      'data-react-route="dashboard"',
      '2026 to date',
      'Jan 1 – Jun 15',
      'Week',
      'Month',
      'Year',
      'Customize',
      'Net cash flow',
      'Monthly details',
      'Spending by category',
      'Net worth',
      'Account balances',
      'All accounts'
    ])
      expect(html).toContain(text);
    expect(html).not.toMatch(/data-action=|<nav|<header|Average spending/);
  });
  it('respects legacy layout choices and keeps Customize available with every section hidden', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    const old = renderRoute(workbook, { flows: false });
    expect(old).not.toContain('Spending by category');
    expect(old).not.toContain('Monthly details');
    expect(old).toContain('Account balances');
    const customized = renderRoute(workbook, { flows: false, spending: true, centavos: false });
    expect(customized).toContain('Spending by category');
    expect(customized).not.toContain('₱250.00');
    const hidden = renderRoute(workbook, { command: false, flows: false, money_shape: false });
    expect(hidden).toContain('No dashboard sections');
    expect(hidden).toContain('Customize dashboard');
  });
  it('keeps empty and negative balances distinct', () => {
    const workbook = makeMinimalWorkbook();
    expect(renderRoute(workbook)).toContain('No spending recorded');
    const raw = makeIncomeAndExpenseWorkbook();
    raw.transactions = raw.transactions.filter((t) => t.template === 'expense_charged');
    const html = renderRoute(raw);
    expect(html).toMatch(/money negative[^>]*>−₱1,200.00/);
    expect(html).not.toContain('NaN');
  });
  it('isolates the current week from the annual cutoff around New Year', () => {
    const activity = {
      asOfDate: '2026-01-02',
      transactions: ['2026-01-03', '2026-01-02', '2025-12-31'].map((date) => ({
        date,
        cashFlow: 0.12,
        spending: []
      }))
    };
    const weekly = dashboardPeriod(activity, 'weekly');
    expect(weekly.start).toBe('2025-12-29');
    expect(weekly.points).toHaveLength(5);
    expect(weekly.net).toBe(0.24);
    expect(weekly.points.at(-1).running).toBe(0.24);
    expect(dashboardPeriod(activity, 'yearly').net).toBe(0.12);
    expect(dashboardPeriod(activity, 'monthly').points).toHaveLength(2);
  });
});
