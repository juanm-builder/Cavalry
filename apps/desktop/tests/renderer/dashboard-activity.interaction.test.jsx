import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { DashboardRoute } from '../../src/renderer/features/dashboard/DashboardRoute.jsx';
import { buildDashboardRouteModel } from '../../src/renderer/features/dashboard/dashboard-route-model.js';
import { AmountVisibilityProvider } from '../../src/renderer/app/AmountVisibilityProvider.jsx';

function setup(hidden = false) {
  const workbook = makeIncomeAndExpenseWorkbook();
  const food = workbook.transactions.find((t) => t.categoryId === 'food');
  workbook.transactions.push(
    { ...food, id: 'other-food', date: '2026-09-04', description: 'Loan for lunch' },
    { ...food, id: 'after-cutoff', date: '2026-09-24', description: 'Future lunch' }
  );
  const model = buildDashboardRouteModel(workbook, {}, { currentDate: '2026-09-12' });
  render(
    <AmountVisibilityProvider storage={{ getItem: () => String(hidden) }}>
      <DashboardRoute model={model} />
    </AmountVisibilityProvider>
  );
  return userEvent.setup();
}
const dialog = () => within(screen.getByRole('dialog'));
const button = (name, root = screen) => root.getByRole('button', { name });
describe('Dashboard activity', () => {
  it('groups all category rows through today and restores the originating row after inspecting its posting', async () => {
    const user = setup();
    await user.click(button(/^Food/));
    expect(dialog().getByText('2 transactions')).toBeTruthy();
    expect(dialog().queryByText('Future lunch')).toBeNull();
    await user.click(button('September 2026', dialog()));
    expect(dialog().getByText('1 transaction')).toBeTruthy();
    const row = button(/Loan for lunch/, dialog());
    expect(row.querySelector('.negative').textContent).toBe('−₱250.00');
    await user.click(row);
    expect(dialog().getByText('Balance after')).toBeTruthy();
    await user.click(button('Back', dialog()));
    expect(document.activeElement).toBe(button(/Loan for lunch/, dialog()));
    await user.click(button('June 2026', dialog()));
    expect(dialog().getByText('Lunch')).toBeTruthy();
    expect(dialog().queryByText('Loan for lunch')).toBeNull();
    await user.click(button('January 2026', dialog()));
    expect(dialog().getByText(/No records for January/)).toBeTruthy();
    await user.click(button('2026 to date', dialog()));
    expect(dialog().getByText('2 transactions')).toBeTruthy();
  });
  it('opens both flow directions across months with the right sign, even for loan descriptions', async () => {
    const user = setup();
    await user.click(button(/^Money out/));
    expect(button(/Loan for lunch/, dialog()).querySelector('.negative').textContent).toBe(
      '−₱250.00'
    );
    await user.click(button('June 2026', dialog()));
    await user.click(button(/1 inflow/, dialog()));
    expect(button(/Salary/, dialog()).querySelector('.positive').textContent).toBe('+₱50,000.00');
    await user.click(button('September 2026', dialog()));
    expect(dialog().getByText('No inflows recorded for this period.')).toBeTruthy();
    await user.click(button(/1 outflow/, dialog()));
    expect(dialog().getByText('Loan for lunch')).toBeTruthy();
  });
  it('shows balances after each posting and accounts with no activity in a selected month', async () => {
    const user = setup();
    await user.click(button(/^Bank/));
    expect(dialog().getByText('Added')).toBeTruthy();
    expect(dialog().getByText('Deducted')).toBeTruthy();
    expect(button(/Streaming/, dialog()).textContent).toContain('Bal. ₱49,501.00');
    await user.click(button('July 2026', dialog()));
    expect(dialog().getByText('No records for July 2026.')).toBeTruthy();
    expect(dialog().getAllByText('₱49,501.00').length).toBeGreaterThan(1);
  });
  it('masks figures in ledger and receipt views, including accessible labels', async () => {
    const user = setup(true);
    await user.click(button(/^Bank/));
    expect(document.body.innerHTML).not.toMatch(/₱|49,501|50,000/);
    await user.click(button(/Streaming/, dialog()));
    expect(document.body.innerHTML).not.toMatch(/₱|49,501|50,000/);
    expect(dialog().getByText('Balance after')).toBeTruthy();
  });
});
