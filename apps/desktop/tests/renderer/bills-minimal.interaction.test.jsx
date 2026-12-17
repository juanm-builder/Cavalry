import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { BillsRoute } from '../../src/renderer/features/recurring/BillsRoute.jsx';
import { buildBillsRouteModelFromBase } from '../../src/renderer/features/recurring/bills-route-model.js';
import { BillOccurrenceModal } from '../../src/renderer/features/recurring/BillOccurrenceModal.jsx';

const candidate = {
  id: 'airpods:2026-09-07',
  recurringItemId: 'airpods',
  name: 'Airpods Installment',
  dueDate: '2026-09-07',
  dueDateCopy: 'September 7, 2026',
  amountCopy: '₱1,332.50',
  frequency: 'Monthly',
  paymentMethod: 'RCBC Credit Card',
  status: 'Review match',
  reconciliation: {
    state: 'candidate',
    statusLabel: 'Review match',
    title: 'Likely transaction found',
    transaction: {
      id: 'txn-airpods',
      date: '2026-09-08',
      description: 'Beyond the Box',
      amountCopy: '₱1,332.50'
    },
    canConfirm: true,
    canReject: true
  }
};

describe('minimal bills page', () => {
  it('shows labeled row actions and dismisses the menu on Escape, outside click, or selection', async () => {
    const user = userEvent.setup();
    const row = { ...candidate, actions: { canEdit: true, canArchive: true } };
    render(<BillsRoute model={{ header: { sheetId: 'september' }, rows: [row] }} />);
    const trigger = screen.getByLabelText('Bill actions');
    const menu = trigger.closest('details');
    await user.click(trigger);
    expect(within(menu).getByText('Edit recurring item')).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(menu.open).toBe(false);
    expect(document.activeElement).toBe(trigger);
    await user.click(trigger);
    await user.click(screen.getByRole('heading', { name: 'Bills & Subscriptions' }));
    expect(menu.open).toBe(false);

    await user.click(trigger);
    await user.click(within(menu).getByRole('button', { name: 'Archive recurring item' }));
    expect(menu.open).toBe(false);
    expect(screen.getByRole('dialog', { name: 'Archive recurring item' })).toBeTruthy();
  });

  it('keeps actions clear of the bottom navigation when the trigger moves', async () => {
    const user = userEvent.setup();
    const row = { ...candidate, actions: { canEdit: true, canArchive: true } };
    const view = render(
      <div className="app-shell">
        <aside className="nav-rail" />
        <header className="top-strip" />
        <BillsRoute model={{ rows: [row] }} />
      </div>
    );
    const trigger = screen.getByLabelText('Bill actions');
    const menu = trigger.closest('details');
    const popover = menu.querySelector('.action-menu-popover');
    const nav = view.container.querySelector('.nav-rail');
    const header = view.container.querySelector('.top-strip');
    const anchor = vi.spyOn(menu, 'getBoundingClientRect');
    const dock = vi.spyOn(nav, 'getBoundingClientRect');
    anchor.mockReturnValue({ left: 707, right: 743, top: 560, bottom: 596 });
    dock.mockReturnValue({ left: 0, right: 787, top: 532 });
    vi.spyOn(header, 'getBoundingClientRect').mockReturnValue({ bottom: 70 });
    Object.defineProperty(popover, 'scrollHeight', { value: 124 });

    await user.click(trigger);
    expect(menu.hasAttribute('data-open-above')).toBe(true);
    expect(popover.style.getPropertyValue('--bill-menu-offset')).toBe('28px');

    anchor.mockReturnValue({ left: 707, right: 743, top: 160, bottom: 196 });
    fireEvent.scroll(window);
    expect(menu.hasAttribute('data-open-above')).toBe(false);
    expect(popover.style.getPropertyValue('--bill-menu-offset')).toBe('0px');

    dock.mockReturnValue({ left: 0, right: 787, top: 280 });
    fireEvent.resize(window);
    expect(menu.hasAttribute('data-open-above')).toBe(true);
    expect(popover.style.getPropertyValue('--bill-menu-room')).toBe('82px');
  });

  it('preserves search and date drafts while toggling filters and changing sort', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const model = { header: { sheetId: 'september' }, filters: { sort: 'dueDate' } };
    const { rerender } = render(<BillsRoute model={model} onAction={onAction} />);
    const search = screen.getByRole('searchbox', { name: 'Search bills' });
    await user.type(search, 'coffee');
    await user.click(screen.getByRole('button', { name: 'Filter and sort bills' }));
    const opened = { ...model, filterOpen: true };
    rerender(<BillsRoute model={opened} onAction={onAction} />);
    const date = screen.getByLabelText('Due Date');
    fireEvent.change(date, { target: { value: '2026-09-30' } });
    rerender(<BillsRoute model={{ ...opened, filters: { sort: 'amount' } }} onAction={onAction} />);
    expect(screen.getByLabelText('Due Date').value).toBe('2026-09-30');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'apply-bills-filter',
      payload: expect.objectContaining({ search: 'coffee', date: '2026-09-30', sort: 'amount' })
    });
    await user.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByLabelText('Due Date').value).toBe('');
    expect(search.value).toBe('');
  });

  it('opens the matching type from Subscriptions and focuses the invalid field on submit', async () => {
    const user = userEvent.setup();
    render(
      <BillsRoute
        model={{ header: { sheetId: 'month' }, filters: { filterKind: 'subscription' } }}
      />
    );
    const add = screen.getByRole('button', { name: 'Create bill or subscription' });
    await user.click(add);
    const name = screen.getByRole('textbox', { name: 'Recurring name' });
    expect(document.activeElement).toBe(name);
    expect(screen.getByLabelText('Notes (Optional)')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save Subscription' }));
    expect(document.activeElement).toBe(name);
    expect(name.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
    await user.type(name, 'Monthly coffee');
    expect(screen.queryByRole('alert')).toBeNull();
    await user.keyboard('{Escape}');
    expect(document.activeElement).toBe(add);
  });

  it('keeps automatic evidence collapsed and opens the linked transaction without changing its record', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onEdit = vi.fn();
    const onClose = vi.fn();
    const row = {
      ...candidate,
      name: 'ChatGPT Pro',
      kind: 'subscription',
      status: 'Paid',
      amountCopy: '₱1,006,490.00',
      categoryName: 'Subscriptions',
      reconciliation: {
        state: 'matched',
        source: 'automatic',
        statusLabel: 'Charged',
        explanation: 'Matched using amount, merchant, date, account.',
        transaction: {
          id: 'txn-chatgpt',
          date: '2026-09-07',
          description: 'ChatGPT Pro',
          amountCopy: '₱1,006,490.00',
          accountName: 'RCBC Credit Card'
        }
      }
    };
    render(<BillOccurrenceModal row={row} onAction={onAction} onEdit={onEdit} onClose={onClose} />);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Charged')).toBeTruthy();
    expect(within(dialog).queryByText('Paid')).toBeNull();
    const evidence = within(dialog).getByText('Why this matched').closest('details');
    expect(evidence.open).toBe(false);
    await user.click(within(dialog).getByText('Why this matched'));
    expect(evidence.open).toBe(true);
    expect(
      within(evidence).getByText('Matched using amount, merchant, date, account.')
    ).toBeTruthy();
    await user.click(within(dialog).getByRole('button', { name: 'View transaction' }));
    expect(onAction).toHaveBeenCalledExactlyOnceWith({
      type: 'open-transaction-detail',
      payload: { transactionId: 'txn-chatgpt' }
    });
    await user.click(within(dialog).getByRole('button', { name: 'Edit recurring rule' }));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(row);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it('opens matching details only on request and preserves confirm and reject payloads', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <BillsRoute
        model={{ header: { sheetId: 'september' }, rows: [candidate] }}
        onAction={onAction}
      />
    );
    expect(screen.queryByText('Likely transaction found')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Review match: Airpods Installment' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('Likely transaction found')).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Confirm match' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'confirm-recurring-transaction-match',
      payload: {
        rowId: candidate.id,
        recurringItemId: 'airpods',
        occurrenceDate: '2026-09-07',
        transactionId: 'txn-airpods'
      }
    });
    await user.click(screen.getByRole('button', { name: 'Not this' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'reject-recurring-transaction-match',
      payload: {
        rowId: candidate.id,
        recurringItemId: 'airpods',
        occurrenceDate: '2026-09-07',
        transactionId: 'txn-airpods'
      }
    });
  });

  it('includes partial allocations and excludes unverified FX without changing totals during search', () => {
    const workbook = { currency: 'PHP', transactions: [], recurringItems: [] };
    const rows = [
      { id: 'paid', kind: 'subscription', status: 'Paid', amount: 1000 },
      { id: 'partial', kind: 'bill', status: 'Partial', amount: 2000, remainingAmount: 1500 },
      { id: 'overdue', kind: 'bill', status: 'Overdue', amount: 300 },
      { id: 'future', kind: 'bill', status: 'Upcoming', amount: 400 },
      { id: 'fx', kind: 'bill', status: 'Overdue', amount: 999, baseAmountVerified: false }
    ];
    const base = {
      rows,
      currency: 'PHP',
      today: '2026-09-27',
      filterOptions: { categories: [], accounts: [], statuses: [], sorts: [] }
    };
    const model = buildBillsRouteModelFromBase(workbook, base);
    const searched = buildBillsRouteModelFromBase(workbook, base, { search: 'no match' });
    expect(model.overview.map((item) => item.value)).toEqual([
      '₱3,700.00',
      '₱1,500.00',
      '₱1,800.00'
    ]);
    expect(searched.overview).toEqual(model.overview);
    expect(searched.rows).toEqual([]);
    expect(
      buildBillsRouteModelFromBase(workbook, base, { filterKind: 'subscription' }).overview.map(
        (item) => item.value
      )
    ).toEqual(['₱1,000.00', '₱1,000.00', '₱0.00']);
  });
});
