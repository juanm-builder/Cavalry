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

  it('reveals one linked value at a time with its exact spoken amount', () => {
    const entries = [
      { id: 'one', appliedCopy: '₱14.00', amountCopy: '₱14.00' },
      { id: 'two', appliedCopy: '₱30.00', amountCopy: '₱80.00' }
    ];
    render(
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <BillOccurrenceModal
          row={{ ...occurrence, reconciliation: { state: 'matched', entries } }}
          onClose={vi.fn()}
        />
      </AmountVisibilityProvider>
    );
    const rows = screen.getByRole('dialog').querySelectorAll('.bill-linked-entry');
    const hidden = (i) => within(rows[i]).getAllByRole('button', { name: 'Amount hidden' });
    const values = () =>
      Array.from(rows, (row) => row.textContent)
        .join(' ')
        .match(/₱[0-9.]+/g);
    expect(values()).toBeNull();
    fireEvent.click(hidden(0)[0]);
    expect(screen.getByRole('button', { name: 'Hide this amount, ₱14.00' })).toBeTruthy();
    expect(values()).toEqual(['₱14.00']);
    expect(hidden(1)).toHaveLength(2);
    fireEvent.click(hidden(1)[0]);
    expect(values()).toEqual(['₱30.00']);
    fireEvent.click(hidden(1)[0]);
    expect(values()).toEqual(['₱80.00']);
    expect(screen.getByRole('button', { name: 'Hide this amount, ₱80.00' })).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(values()).toBeNull();
  });

  it('announces the preview amount and currency together without JSX separators', () => {
    render(
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <BillsEditorModal
          initialValues={subscription}
          today="2027-01-31"
          options={{ frequencies: ['Monthly'] }}
          onAction={vi.fn()}
          onClose={vi.fn()}
        />
      </AmountVisibilityProvider>
    );
    const preview = within(screen.getByLabelText('Schedule preview'));
    fireEvent.click(preview.getByRole('button', { name: 'Amount hidden' }));
    expect(preview.getByRole('button', { name: 'Hide this amount, 900.00 PHP' })).toBeTruthy();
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
