import React, { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { BillsRoute } from '../../src/renderer/features/recurring/BillsRoute.jsx';
import { createBillsController } from '../../src/renderer/features/recurring/bills-controller.js';

describe('Starting the month from a bill', () => {
  it('keeps schedules and does not post a charge when starting an empty or projected month', async () => {
    const user = userEvent.setup();
    const controller = createBillsController({ currentDate: '2026-12-26' });
    const initial = {
      ...makeIncomeAndExpenseWorkbook(),
      sheets: [],
      transactions: [],
      recurringItems: [
        {
          kind: 'subscription',
          frequency: 'Monthly',
          categoryId: 'subscriptions',
          accountId: 'credit-card',
          currency: 'PHP',
          id: 'hosting',
          name: 'Hosting',
          anchorDate: '2026-12-23',
          amount: 900
        }
      ]
    };
    let current = initial;
    const events = [];
    function Route() {
      const [workbook, setWorkbook] = useState(initial);
      const [viewState, setViewState] = useState({});
      function onAction(action) {
        const result = controller.handleAction(workbook, action, { viewState });
        expect(result.ok).toBe(true);
        current = result.workbook;
        setWorkbook(current);
        for (const event of result.events) {
          if (event.type === 'bills/view-state-change-requested') {
            setViewState((prev) => ({ ...prev, ...event.payload.patch }));
          } else events.push(event);
        }
        return result;
      }
      return <BillsRoute model={controller.buildModel(workbook, viewState)} onAction={onAction} />;
    }
    render(<Route />);
    await user.click(screen.getByRole('button', { name: 'Start December 2026' }));
    expect(screen.getByRole('button', { name: 'Create bill or subscription' }).disabled).toBe(
      false
    );
    expect(screen.getByText('Dec 23', { exact: false })).toBeTruthy();
    await user.click(screen.getByText('Jan 23'));
    const detail = within(screen.getByRole('dialog'));
    expect(detail.queryByRole('button', { name: 'Record charge' })).toBeNull();
    await user.click(detail.getByRole('button', { name: 'Start January 2027' }));
    expect(current.sheets.map((s) => s.id)).toEqual(['sheet-2026-12', 'sheet-2027-01']);
    expect(current.sheets[1]).toMatchObject({
      monthKey: '2027-01',
      monthIndex: 0,
      budgets: [],
      entries: [],
      budgetLineItems: []
    });
    expect(initial.sheets).toEqual([]);
    expect(current.transactions).toEqual([]);
    expect(current.recurringItems).toEqual(initial.recurringItems);
    expect(events).toEqual([{ type: 'schedule-save' }, { type: 'schedule-save' }]);
    await user.click(screen.getByRole('button', { name: 'Record charge' }));
    expect(events.at(-1)).toMatchObject({
      type: 'recurring/payment-requested',
      payload: { sheetId: 'sheet-2027-01', dueDate: '2027-01-23', recurringItemId: 'hosting' }
    });
  });

  it('rejects invalid months and reuses an existing month even with a legacy ID', () => {
    const controller = createBillsController();
    const workbook = { ...makeIncomeAndExpenseWorkbook(), sheets: [{ id: 'dec', monthIndex: 11 }] };
    const start = (monthKey) =>
      controller.handleAction(workbook, { type: 'start-billing-month', payload: { monthKey } });
    expect(start('2026-13').ok).toBe(false);
    const same = start('2026-12');
    expect(same.events).toEqual([]);
    expect(same.workbook).toBe(workbook);
  });
});
