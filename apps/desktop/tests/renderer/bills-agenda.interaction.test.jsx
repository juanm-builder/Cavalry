import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { AmountVisibilityProvider } from '../../src/renderer/app/AmountVisibilityProvider.jsx';
import { BillsRoute } from '../../src/renderer/features/recurring/BillsRoute.jsx';
import { createBillsController } from '../../src/renderer/features/recurring/bills-controller.js';

function renderAgenda({
  hidden = false,
  concurrent = false,
  partial = false,
  future = false
} = {}) {
  const user = userEvent.setup();
  const controller = createBillsController({ currentDate: '2026-12-26' });
  const onEvent = vi.fn();
  const subscription = {
    kind: 'subscription',
    frequency: 'Monthly',
    categoryId: 'subscriptions',
    accountId: 'credit-card',
    currency: 'PHP'
  };
  const workbook = {
    ...makeIncomeAndExpenseWorkbook(),
    sheets: [{ id: 'december', monthIndex: 11 }],
    recurringItems: [
      { ...subscription, id: 'tv', name: 'Streaming', anchorDate: '2026-12-04', amount: 2100 },
      { ...subscription, id: 'web', name: 'Hosting', anchorDate: '2026-12-23', amount: 1300 }
    ],
    transactions: [
      {
        id: 'tv-december',
        date: '2026-12-06',
        template: 'expense_charged',
        description: 'Streaming',
        categoryId: 'subscriptions',
        originalCurrency: 'PHP',
        amount: 2100,
        baseAmount: 2100,
        lines: [
          {
            accountId: 'subscriptions-expense',
            direction: 'debit',
            amount: 2100,
            baseAmount: 2100
          },
          { accountId: 'credit-card', direction: 'credit', amount: 2100, baseAmount: 2100 }
        ]
      }
    ]
  };

  if (future)
    Object.assign(workbook.transactions[0], {
      date: '2026-12-28',
      recurringItemId: 'tv',
      recurringOccurrenceDate: '2026-12-04'
    });
  if (concurrent || partial) {
    if (concurrent) workbook.transactions.push({ ...workbook.transactions[0], id: 'tv-iphone' });
    workbook.recurringReconciliations = workbook.transactions.map((payment) => ({
      id: 'part-' + payment.id,
      transactionId: payment.id,
      decision: 'matched',
      recurringItemId: 'tv',
      occurrenceDate: '2026-12-04',
      method: 'explicit',
      allocatedBaseAmount: partial ? 1000 : 2100
    }));
  }

  function Route() {
    const [viewState, setViewState] = useState({});
    function onAction(action) {
      const result = controller.handleAction(workbook, action, { viewState });
      for (const event of result.events) {
        if (event.type === 'bills/view-state-change-requested') {
          setViewState((state) => ({ ...state, ...event.payload.patch }));
        } else onEvent(event);
      }
      return result;
    }
    return <BillsRoute model={controller.buildModel(workbook, viewState)} onAction={onAction} />;
  }

  const { container } = render(
    <AmountVisibilityProvider storage={{ getItem: () => String(hidden), setItem: vi.fn() }}>
      <Route />
    </AmountVisibilityProvider>
  );
  async function select(label, option) {
    await user.click(screen.getByRole('combobox', { name: label }));
    await user.click(screen.getByRole('option', { name: option }));
  }
  return { user, onEvent, container, select };
}

describe('Bills agenda interactions', () => {
  it('opens a future linked payment without treating it as paid or offering to record it again', async () => {
    const { user, onEvent } = renderAgenda({ future: true });
    await user.click(screen.getByRole('button', { name: 'Not recorded: Streaming' }));
    const detail = within(screen.getByRole('dialog'));
    expect(detail.getByText(/A linked entry dated Dec 28/)).toBeTruthy();
    expect(detail.queryByText('No transaction recorded yet.')).toBeNull();
    expect(detail.queryByRole('button', { name: 'Record charge' })).toBeNull();
    await user.click(detail.getByRole('button', { name: 'View future entry' }));
    expect(onEvent.mock.calls.at(-1)[0].payload.transactionId).toBe('tv-december');
  });

  it('keeps competing payments visible and lets the user inspect either one without re-posting', async () => {
    const { user, onEvent } = renderAgenda({ concurrent: true });
    await user.click(screen.getByRole('button', { name: /Recorded in December/ }));
    expect(screen.queryByText('Check 2 entries')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Show items to check' }));
    const check = screen.getByRole('button', { name: 'Check 2 entries: Streaming' });
    expect(check.textContent).toContain('₱4,200.00');
    await user.click(check);
    const detail = within(screen.getByRole('dialog'));
    expect(detail.getByText(/above the expected amount/)).toBeTruthy();
    expect(detail.queryByRole('button', { name: 'Record charge' })).toBeNull();
    for (const n of [1, 2])
      await user.click(detail.getByRole('button', { name: 'View entry ' + n }));
    expect(onEvent.mock.calls.map(([event]) => event.payload.transactionId).sort()).toEqual([
      'tv-december',
      'tv-iphone'
    ]);
  });

  it('explains an empty review list and returns to the full schedule', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <BillsRoute
        onAction={onAction}
        model={{
          today: '2026-12-26',
          filters: { status: 'attention' },
          filterChips: ['Needs Attention'],
          header: { sheetId: 'december' },
          agenda: { reviewRows: [], upcomingRows: [], recordedRows: [] }
        }}
      />
    );
    expect(screen.getByText('Nothing needs review in this view.')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Show all statuses' }));
    expect(onAction).toHaveBeenCalledWith({
      type: 'set-bills-status',
      payload: { billsStatus: 'all' }
    });
  });

  it('keeps a partial bill in review once and includes what was paid in this month’s history', async () => {
    const { user, select } = renderAgenda({ partial: true });
    // Keep the January renewal out of this December installment check.
    await select('Upcoming date range', 'Next 7 days');
    expect(screen.getAllByText('Streaming')).toHaveLength(1);
    expect(screen.getByText('₱1,100.00')).toBeTruthy();
    expect(screen.getByText('Partial payments on 1 open item')).toBeTruthy();
    expect(screen.getByText('₱1,000.00')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: /Recorded in December/ }));
    expect(screen.queryByText('Partial payments on 1 open item')).toBeNull();
    expect(screen.getByRole('button', { name: /Recorded in December.*₱1,000.00/ })).toBeTruthy();
  });

  it('keeps both sides of a partial payment private', () => {
    const { container } = renderAgenda({ partial: true, hidden: true });
    expect(screen.getByText('Partial payments on 1 open item')).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/(?:1,000|1,100|2,100)\.00/);
  });

  it('hides each payment and the difference in the review sheet when amounts are private', async () => {
    const { user } = renderAgenda({ concurrent: true, hidden: true });
    await user.click(screen.getByText('Check 2 entries'));
    expect(screen.getByRole('dialog').innerHTML).not.toMatch(/(?:2,100|4,200)\.00/);
  });

  it('keeps the selected horizon when visiting a billing month and returning to today', async () => {
    const { user, select } = renderAgenda();
    expect(screen.getByText('₱3,400.00')).toBeTruthy();
    expect(screen.getByText('Jan 23')).toBeTruthy();
    await select('Upcoming date range', 'Next 14 days');
    expect(screen.queryByText('Jan 23')).toBeNull();
    expect(screen.getByText('Jan 4')).toBeTruthy();
    await select('Bills month', 'December 2026');
    expect(screen.getByLabelText('Billing overview')).toBeTruthy();
    expect(screen.queryByText('Jan 4')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Back to today/ }));
    expect(screen.getByText('Next 14 days')).toBeTruthy();
    expect(screen.getByText('Jan 4')).toBeTruthy();
    expect(screen.queryByText('Jan 23')).toBeNull();
  });

  it('requests a linked charge for December and blocks recording January without a sheet', async () => {
    const { user, onEvent } = renderAgenda();
    await user.click(screen.getByRole('button', { name: 'Not recorded: Hosting' }));
    const details = screen.getByRole('dialog');
    expect(within(details).getByText('Dec 23, 2026')).toBeTruthy();
    await user.click(within(details).getByRole('button', { name: 'Record charge' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onEvent).toHaveBeenCalledWith({
      type: 'recurring/payment-requested',
      payload: expect.objectContaining({
        sheetId: 'december',
        recurringItemId: 'web',
        recurringOccurrenceDate: '2026-12-23',
        recurringTrackingMode: 'link',
        primaryAccountId: 'credit-card',
        amount: 1300
      })
    });
    await user.click(screen.getByText('Jan 23'));
    expect(screen.getByText('Forecast only')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record charge' })).toBeNull();
    expect(onEvent).toHaveBeenCalledTimes(1);
  });

  it('applies search and status across all groups, then clears both', async () => {
    const { user, select } = renderAgenda();
    await user.click(screen.getByRole('button', { name: 'Search items' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search bills' }), 'host{Enter}');
    expect(screen.queryByText('Streaming')).toBeNull();
    expect(screen.getAllByText('Hosting')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Filter and sort bills' }));
    await select('Status', 'Upcoming');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByText('Hosting')).toBeTruthy();
    expect(screen.getByText('Jan 23')).toBeTruthy();
    expect(screen.queryByText('Streaming')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.getAllByText('Streaming')).toHaveLength(2);
    expect(screen.getAllByText('Hosting')).toHaveLength(2);
  });

  it('opens the matching workbook month for an exact date and clears the date when returning to today', async () => {
    const { user } = renderAgenda();
    await user.click(screen.getByRole('button', { name: 'Filter and sort bills' }));
    fireEvent.change(screen.getByLabelText('Due Date'), { target: { value: '2026-12-23' } });
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(screen.getByLabelText('Billing overview')).toBeTruthy();
    expect(screen.getByText('Hosting')).toBeTruthy();
    expect(screen.queryByText('Streaming')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Back to today/ }));
    expect(screen.getByLabelText('Due Date').value).toBe('');
    expect(screen.getAllByText('Streaming')).toHaveLength(2);
  });

  it('allows suggestions to be dismissed, restored and reviewed without saving', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <BillsRoute
        onAction={onAction}
        model={{
          today: '2026-12-26',
          header: { sheetId: 'december' },
          subscriptionReview: {
            status: 'complete',
            candidates: [
              {
                id: 'suggestion',
                name: 'Hosting',
                amount: 150,
                amountCopy: '₱150.00',
                kind: 'subscription',
                transactionCount: 2,
                nextDueDate: '2027-01-07'
              }
            ]
          }
        }}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Dismiss Hosting suggestion' }));
    expect(screen.queryByText('Hosting')).toBeNull();
    await user.click(screen.getByRole('button', { name: /Show dismissed/ }));
    expect(onAction).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Review Hosting recurring suggestion' }));
    expect(screen.getByDisplayValue('Hosting')).toBeTruthy();
    expect(screen.getByDisplayValue('2027-01-07')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await user.click(screen.getByRole('button', { name: 'Close suggestions' }));
    expect(onAction).toHaveBeenLastCalledWith({ type: 'close-subscription-review', payload: {} });
    expect(onAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'save-recurring-item' })
    );
  });

  it('keeps row descriptions and totals private when collapsing and reopening history', async () => {
    const { user, container } = renderAgenda({ hidden: true });
    const history = screen.getByRole('button', { name: /Recorded in December/ });
    expect(screen.getByText('Dec 6')).toBeTruthy();
    expect(screen.getByText('Jan 4').closest('button').getAttribute('aria-description')).toContain(
      'Amount hidden'
    );
    expect(container.innerHTML).not.toMatch(/(?:1,300|2,100|3,400)\.00/);
    await user.click(history);
    expect(history.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Dec 6')).toBeNull();
    expect(within(history).getByLabelText('Amount hidden')).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/(?:1,300|2,100|3,400)\.00/);
    await user.click(history);
    expect(screen.getByText('Dec 6')).toBeTruthy();
    expect(screen.getByText('Jan 4')).toBeTruthy();
  });
});
