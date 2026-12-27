import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { AmountVisibilityProvider } from '../../src/renderer/app/AmountVisibilityProvider.jsx';
import { BillOccurrenceModal } from '../../src/renderer/features/recurring/BillOccurrenceModal.jsx';
import { BillsEditorModal } from '../../src/renderer/features/recurring/BillsEditorModal.jsx';

const subscription = {
  recurringItemId: 'cloud',
  kind: 'subscription',
  name: 'Cloud storage',
  dueDate: '2027-01-31',
  amount: '900',
  currency: 'PHP',
  frequency: 'Monthly',
  isActive: true
};
const occurrence = {
  ...subscription,
  sheetId: 'january',
  id: 'cloud:2027-01-31:0',
  amountCopy: '₱900.00',
  status: 'Expected charge not recorded',
  actions: { canPay: true }
};

describe('Bills agenda dialogs', () => {
  it('previews the usual schedule from today, honoring month ends and changes without saving', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <BillsEditorModal
        initialValues={subscription}
        today="2027-01-31"
        options={{ frequencies: ['Monthly', 'One-time'] }}
        onAction={onAction}
        onClose={vi.fn()}
      />
    );
    const preview = screen.getByLabelText('Schedule preview');
    const dates = () => Array.from(preview.querySelectorAll('time'), (entry) => entry.dateTime);
    expect(dates()).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    fireEvent.change(screen.getByLabelText('Recurring due date'), {
      target: { value: '2026-11-13' }
    });
    expect(dates()).toEqual(['2027-02-13', '2027-03-13', '2027-04-13']);
    await user.click(screen.getByRole('combobox', { name: 'Recurring frequency' }));
    await user.click(screen.getByRole('option', { name: 'One-time' }));
    expect(within(preview).getByText('No upcoming dates')).toBeTruthy();
    await user.click(screen.getByRole('checkbox', { name: /^Active/ }));
    expect(within(preview).getByText('Inactive schedule')).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();
  });

  it('opens the correct recording flow without posting a transaction directly', async () => {
    const user = userEvent.setup();
    const onPay = vi.fn();
    const onAction = vi.fn();
    const dialog = (row) => (
      <BillOccurrenceModal row={row} onPay={onPay} onAction={onAction} onClose={vi.fn()} />
    );
    const view = render(dialog(occurrence));
    await user.click(screen.getByRole('button', { name: 'Record charge' }));
    expect(onPay).toHaveBeenCalledExactlyOnceWith(occurrence);
    const bill = { ...occurrence, kind: 'bill', expectedTransactionKind: 'liability_payment' };
    view.rerender(dialog(bill));
    await user.click(screen.getByRole('button', { name: 'Record payment' }));
    expect(onPay).toHaveBeenLastCalledWith(bill);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('keeps projected months and pending matches out of recording, including in privacy mode', () => {
    const dialog = (row) => (
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <BillOccurrenceModal row={row} onPay={vi.fn()} onClose={vi.fn()} />
      </AmountVisibilityProvider>
    );
    const view = render(dialog({ ...occurrence, sheetId: '' }));
    expect(screen.getByText('Forecast only')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).not.toContain('900.00');
    expect(screen.queryByRole('button', { name: 'Record charge' })).toBeNull();
    view.rerender(
      dialog({
        ...occurrence,
        reconciliation: {
          state: 'partial',
          pendingCandidate: {
            state: 'candidate',
            transaction: { id: 'txn', amountCopy: '₱350.00' },
            canConfirm: true
          }
        }
      })
    );
    expect(screen.getByRole('button', { name: 'Confirm match' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Record charge' })).toBeNull();
    expect(screen.getByRole('dialog').textContent).not.toContain('350.00');
  });
});
