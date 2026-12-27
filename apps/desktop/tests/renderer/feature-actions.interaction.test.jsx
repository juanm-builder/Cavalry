import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { buildDashboardRouteModel } from '../../src/renderer/features/dashboard/dashboard-route-model.js';
import { AppRouter } from '../../src/renderer/app/AppRouter.jsx';
import { AppShell } from '../../src/renderer/app/AppShell.jsx';
import { AccountRoute } from '../../src/renderer/features/accounts/AccountRoute.jsx';
import { DashboardRoute } from '../../src/renderer/features/dashboard/DashboardRoute.jsx';
import { ImportPreviewModal } from '../../src/renderer/features/import-export/ImportPreviewModal.jsx';
import { BillsRoute } from '../../src/renderer/features/recurring/BillsRoute.jsx';
import { SettingsRoute } from '../../src/renderer/features/settings/SettingsRoute.jsx';
import { chooseOption, selectedOptionLabel } from './select-helpers.js';

function makeWorkbook() {
  return {
    id: 'workbook-actions',
    version: 2,
    name: 'Action Tests',
    year: 2026,
    currency: 'PHP',
    settings: {},
    accounts: [],
    categories: [],
    transactions: [],
    sheets: []
  };
}

function makeDashboardModel(currentDate = '2026-06-15') {
  return buildDashboardRouteModel(makeIncomeAndExpenseWorkbook(), {}, { currentDate });
}

function makeBudgetModel() {
  return {
    currency: 'PHP',
    periodLabel: 'June 2026',
    range: { start: '2026-06-01', end: '2026-06-30' },
    sheet: { id: 'sheet-june' },
    summary: {},
    categoryRows: [],
    spendingRows: []
  };
}

function makeBillsModel(overrides = {}) {
  return {
    header: {
      sheetId: 'sheet-june',
      sheetOptions: [
        { value: 'sheet-june', label: 'June 2026' },
        { value: 'sheet-july', label: 'July 2026' }
      ],
      scanLabel: 'Find recurring charges',
      scanDisabled: false
    },
    filters: {
      filterKind: 'all',
      search: '',
      sort: 'dueDate'
    },
    sortOptions: [
      { value: 'dueDate', label: 'Due date' },
      { value: 'name', label: 'Name' }
    ],
    summaryPills: [
      { status: 'overdue', tone: 'bad', label: 'Overdue', value: '1', detail: 'Needs attention' }
    ],
    filterOpen: false,
    hasRows: false,
    rowCount: 0,
    pagination: {
      visible: true,
      currentPage: 1,
      totalPages: 3,
      showingStart: 1,
      showingEnd: 10,
      rowCount: 25,
      rowsPerPage: 10
    },
    ...overrides
  };
}

function makeBillRow(overrides = {}) {
  return {
    id: 'recurring-chatgpt:2026-07-14:0',
    recurringItemId: 'recurring-chatgpt',
    name: 'ChatGPT Pro',
    kind: 'subscription',
    categoryId: 'subscriptions',
    accountId: 'rcbc-card',
    amount: 6490,
    amountCopy: 'PHP 6,490.00',
    currency: 'PHP',
    dueDate: '2026-07-14',
    dueDateCopy: 'July 14, 2026',
    relativeDateLabel: '2 days overdue',
    status: 'Overdue',
    tone: 'bad',
    icon: 'sync',
    metaLabel: 'Subscription • Subscriptions • RCBC Credit Card • Monthly',
    note: '',
    transaction: null,
    actions: {
      canPay: true,
      canEdit: true,
      canArchive: true,
      canOpenTransaction: false
    },
    ...overrides
  };
}

describe('feature action callbacks', () => {
  it('forwards AppRouter actions without exposing DOM events', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <AppRouter
        routeId="accounts"
        routeModels={{ accounts: { summary: {}, accountRows: [], selectedAccount: null } }}
        onAction={onAction}
      />
    );

    await user.click(screen.getByRole('button', { name: /^Create account/ }));

    expect(onAction).toHaveBeenCalledWith({
      type: 'open-account-create',
      payload: {}
    });
  });

  it('opens the selected account transactions from Accounts', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <AccountRoute
        model={{
          summary: {},
          accountRows: [],
          selectedAccount: {
            id: 'bank',
            name: 'Bank',
            typeLabel: 'Asset Account',
            institution: 'Bank',
            balanceCopy: 'PHP 100.00',
            historyRows: []
          }
        }}
        onAction={onAction}
      />
    );

    await user.click(screen.getByRole('button', { name: 'View Transactions' }));

    expect(onAction).toHaveBeenCalledWith({
      type: 'open-account-transactions',
      payload: { accountId: 'bank' }
    });
  });

  it.each([
    [/^Money in\b/i, /Salary/, 'txn-salary'],
    [/^Money out\b/i, /Lunch/, 'txn-food-cash'],
    [/^Food/, /Lunch/, 'txn-food-cash'],
    [/^Bank/, /Salary/, 'txn-salary']
  ])(
    'opens full transaction details from the dashboard via %s',
    async (entry, row, transactionId) => {
      const user = userEvent.setup();
      const onAction = vi.fn();
      render(<DashboardRoute model={makeDashboardModel()} onAction={onAction} />);

      await user.click(screen.getByRole('button', { name: entry }));
      const activity = within(screen.getByRole('dialog'));
      await user.click(activity.getByRole('button', { name: row }));
      const receipt = within(screen.getByRole('dialog'));
      await user.click(receipt.getByRole('button', { name: 'View full details' }));
      expect(onAction).toHaveBeenCalledWith({
        type: 'open-transaction-detail',
        payload: { transactionId }
      });
    }
  );

  it('changes the cash flow timeline and category activity with the dashboard period', async () => {
    const user = userEvent.setup();
    render(<DashboardRoute model={makeDashboardModel('2026-07-08')} />);

    const switchTo = async (period, details, count) => {
      await user.click(screen.getByRole('button', { name: period }));
      expect(screen.getByRole('button', { name: period }).getAttribute('aria-pressed')).toBe(
        'true'
      );
      expect(screen.getByRole('button', { name: details })).not.toBeNull();
      expect(Number(screen.getByRole('slider').max) + 1).toBe(count);
    };
    expect(screen.getByRole('button', { name: 'Year' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: /^Food/ })).not.toBeNull();

    await switchTo('Month', 'Daily details', 8);
    expect(screen.queryByRole('button', { name: /^Food/ })).toBeNull();
    await switchTo('Week', 'Daily details', 3);
    expect(screen.queryByRole('button', { name: /^Food/ })).toBeNull();
    await switchTo('Year', 'Monthly details', 7);
    expect(screen.getByRole('button', { name: /^Food/ })).not.toBeNull();
  });

  it('captures checkbox and select values as serializable payloads', async () => {
    const user = userEvent.setup();
    const accountAction = vi.fn();
    const { unmount } = render(
      <AccountRoute
        onAction={accountAction}
        model={{ summary: {}, accountRows: [], selectedAccount: null, showArchived: false }}
      />
    );

    await user.click(screen.getByRole('checkbox', { name: 'Active only' }));
    expect(accountAction).toHaveBeenCalledWith({
      type: 'toggle-archived-accounts',
      payload: { checked: false }
    });
    unmount();

    const billsAction = vi.fn();
    render(
      <BillsRoute
        onAction={billsAction}
        model={makeBillsModel({
          filterOpen: true,
          filterOptions: {
            statuses: [
              { value: 'all', label: 'All statuses' },
              { value: 'overdue', label: 'Overdue' }
            ]
          }
        })}
      />
    );
    await chooseOption(user, screen.getByLabelText('Bills month'), 'July 2026');
    expect(billsAction).toHaveBeenLastCalledWith({
      type: 'set-bills-sheet',
      payload: { value: 'sheet-july' }
    });
    await chooseOption(user, screen.getByLabelText('Bills rows per page'), '25');
    expect(billsAction).toHaveBeenLastCalledWith({
      type: 'set-bills-rows-per-page',
      payload: { value: 25 }
    });
    await chooseOption(user, screen.getByRole('combobox', { name: 'Status' }), 'Overdue');
    await user.click(screen.getByRole('button', { name: 'Apply' }));
    expect(billsAction).toHaveBeenLastCalledWith({
      type: 'apply-bills-filter',
      payload: expect.objectContaining({ status: 'overdue' })
    });
  });

  it('emits serializable reconciliation review and undo payloads', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const transaction = {
      id: 'transaction-chatgpt',
      date: '2026-07-14',
      description: 'ChatGPT Pro',
      amountCopy: 'PHP 6,490.00',
      accountName: 'RCBC Credit Card'
    };
    const candidate = makeBillRow({
      reconciliation: {
        state: 'candidate',
        source: 'scored',
        statusLabel: 'Review match',
        title: 'Likely transaction found',
        detail: 'ChatGPT Pro • Jul 14 • PHP 6,490.00 • RCBC Credit Card',
        explanation: 'Same merchant, amount, account, and billing date.',
        transaction,
        canConfirm: true,
        canReject: true,
        canUndo: false
      }
    });
    const rendered = render(
      <BillsRoute onAction={onAction} model={makeBillsModel({ rows: [candidate], rowCount: 1 })} />
    );
    const matchPayload = {
      rowId: 'recurring-chatgpt:2026-07-14:0',
      recurringItemId: 'recurring-chatgpt',
      occurrenceDate: '2026-07-14',
      transactionId: 'transaction-chatgpt'
    };

    await user.click(screen.getByRole('button', { name: 'Review match: ChatGPT Pro' }));
    await user.click(screen.getByRole('button', { name: 'Not this' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'reject-recurring-transaction-match',
      payload: matchPayload
    });
    await user.click(screen.getByRole('button', { name: 'View transaction' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'open-transaction-detail',
      payload: { transactionId: 'transaction-chatgpt' }
    });
    await user.click(screen.getByRole('button', { name: 'Confirm match' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'confirm-recurring-transaction-match',
      payload: matchPayload
    });

    const matched = makeBillRow({
      actions: {
        canPay: false,
        canEdit: true,
        canArchive: true,
        canOpenTransaction: true
      },
      reconciliation: {
        state: 'matched',
        source: 'automatic',
        statusLabel: 'Charged',
        title: 'Matched automatically',
        detail: 'ChatGPT Pro • Jul 14 • PHP 6,490.00 • RCBC Credit Card',
        explanation: 'Same merchant, amount, account, and billing date.',
        transaction,
        canConfirm: false,
        canReject: false,
        canUndo: true
      }
    });
    rendered.rerender(
      <BillsRoute onAction={onAction} model={makeBillsModel({ rows: [matched], rowCount: 1 })} />
    );
    await user.click(screen.getByRole('button', { name: 'Close occurrence details' }));
    await user.click(rendered.container.querySelector('summary[aria-label="Bill actions"]'));
    await user.click(screen.getByRole('button', { name: 'Undo matched transaction' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'undo-recurring-transaction-match',
      payload: matchPayload
    });
  });

  it('preserves the complete bill payment preset when opening the transaction composer', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const debtPayment = makeBillRow({
      id: 'recurring-card-statement:2026-07-25:0',
      recurringItemId: 'recurring-card-statement',
      name: 'RCBC Card Statement',
      categoryId: 'card-payment',
      accountId: 'rcbc-card',
      fundingAccountId: 'bpi-bank',
      amount: 12000,
      currency: 'PHP',
      dueDate: '2026-07-25',
      expectedTransactionKind: 'liability_payment',
      paymentTemplate: 'transfer'
    });
    const rendered = render(
      <BillsRoute
        onAction={onAction}
        model={makeBillsModel({ rows: [debtPayment], rowCount: 1 })}
      />
    );

    await user.click(rendered.container.querySelector('summary[aria-label="Bill actions"]'));
    await user.click(screen.getByRole('button', { name: 'Post linked transaction' }));

    expect(onAction).toHaveBeenLastCalledWith({
      type: 'pay-bill-row',
      payload: {
        sheetId: 'sheet-june',
        recurringItemId: 'recurring-card-statement',
        dueDate: '2026-07-25',
        billRowId: 'recurring-card-statement:2026-07-25:0',
        amount: 12000,
        currency: 'PHP',
        description: 'RCBC Card Statement',
        categoryId: 'card-payment',
        primaryAccountId: 'bpi-bank',
        secondaryAccountId: 'rcbc-card',
        template: 'transfer',
        sourceRoute: 'bills',
        recurringTrackingMode: 'link',
        recurringOccurrenceDate: '2026-07-25'
      }
    });
  });

  it('posts only the remaining amount and can undo a partial reconciliation', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const transaction = {
      id: 'transaction-rent-deposit',
      date: '2026-07-10',
      description: 'Rent deposit',
      amountCopy: 'PHP 8,000.00',
      accountName: 'BPI'
    };
    const partial = makeBillRow({
      id: 'recurring-rent:2026-07-15:0',
      recurringItemId: 'recurring-rent',
      name: 'Rent',
      kind: 'bill',
      amount: 20000,
      paymentAmount: 12000,
      amountCopy: 'PHP 20,000.00',
      categoryId: 'housing',
      accountId: 'bpi-bank',
      dueDate: '2026-07-15',
      actions: {
        canPay: true,
        canEdit: true,
        canArchive: true,
        canOpenTransaction: true
      },
      reconciliation: {
        state: 'partial',
        source: 'explicit',
        statusLabel: 'Partially paid',
        title: 'Partial payment recorded',
        transaction,
        canConfirm: false,
        canReject: false,
        canUndo: true
      }
    });
    const rendered = render(
      <BillsRoute onAction={onAction} model={makeBillsModel({ rows: [partial], rowCount: 1 })} />
    );

    await user.click(rendered.container.querySelector('summary[aria-label="Bill actions"]'));
    await user.click(screen.getByRole('button', { name: 'Post linked transaction' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'pay-bill-row',
      payload: expect.objectContaining({
        recurringItemId: 'recurring-rent',
        amount: 12000,
        recurringOccurrenceDate: '2026-07-15'
      })
    });

    await user.click(screen.getByRole('button', { name: 'Undo matched transaction' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'undo-recurring-transaction-match',
      payload: {
        rowId: 'recurring-rent:2026-07-15:0',
        recurringItemId: 'recurring-rent',
        occurrenceDate: '2026-07-15',
        transactionId: 'transaction-rent-deposit'
      }
    });
  });

  it('confirms a suggested remaining payment on a partial bill', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const proofTransaction = {
      id: 'transaction-rent-first',
      date: '2026-07-10',
      description: 'Rent first payment',
      amountCopy: 'PHP 8,000.00',
      accountName: 'BPI'
    };
    const candidateTransaction = {
      id: 'transaction-rent-second',
      date: '2026-07-15',
      description: 'Rent balance',
      amountCopy: 'PHP 12,000.00',
      accountName: 'BPI'
    };
    const partial = makeBillRow({
      id: 'recurring-rent:2026-07-15:0',
      recurringItemId: 'recurring-rent',
      name: 'Rent',
      kind: 'bill',
      amount: 20000,
      amountCopy: 'PHP 20,000.00',
      categoryId: 'housing',
      accountId: 'bpi-bank',
      dueDate: '2026-07-15',
      actions: {
        canPay: false,
        canEdit: true,
        canArchive: true,
        canOpenTransaction: true,
        canReviewPossibleTransaction: true
      },
      reconciliation: {
        state: 'partial',
        source: 'manual',
        statusLabel: 'Partially paid',
        title: 'Partial payment recorded',
        transaction: proofTransaction,
        canUndo: true,
        pendingCandidate: {
          state: 'candidate',
          source: 'scored',
          statusLabel: 'Review match',
          title: 'Likely remaining payment found',
          transaction: candidateTransaction,
          canConfirm: true,
          canReject: true,
          canUndo: false
        }
      }
    });
    render(
      <BillsRoute onAction={onAction} model={makeBillsModel({ rows: [partial], rowCount: 1 })} />
    );

    expect(screen.queryByRole('button', { name: 'Post linked transaction' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Partially paid: Rent' }));
    await user.click(screen.getByRole('button', { name: 'Confirm match' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'confirm-recurring-transaction-match',
      payload: {
        rowId: 'recurring-rent:2026-07-15:0',
        recurringItemId: 'recurring-rent',
        occurrenceDate: '2026-07-15',
        transactionId: 'transaction-rent-second'
      }
    });
  });

  it('serializes model-authoritative Advisor fields for lifecycle actions', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const { container } = render(
      <SettingsRoute
        onAction={onAction}
        model={{
          workbook: {},
          files: {},
          advisor: {
            settings: {
              provider: 'custom',
              endpoint: 'http://127.0.0.1:8080/v1',
              model: 'qwen-local',
              localModelPath: '/models/qwen.gguf',
              mmprojPath: '/models/mmproj.gguf',
              contextWindowTokens: 4096
            },
            toggle: { label: 'Start Model', disabled: false },
            contextOptions: [{ value: 4096, label: '4K' }],
            microphone: {}
          }
        }}
      />
    );

    await user.click(screen.getByRole('tab', { name: /Assistant/ }));
    const provider = screen.getByRole('combobox', { name: 'Connection' });
    await user.click(screen.getByRole('button', { name: 'Clear vision projector' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'clear-mmproj',
      payload: {}
    });
    await user.click(screen.getAllByRole('button', { name: /Browse/ })[0]);
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'choose-local-model',
      payload: expect.objectContaining({
        provider: 'custom',
        localModelPath: '/models/qwen.gguf',
        mmprojPath: '/models/mmproj.gguf'
      })
    });
    await chooseOption(user, provider, 'ChatGPT / OpenAI');
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'set-advisor-provider',
      payload: { value: 'openai' }
    });
    expect(selectedOptionLabel(provider)).toBe('Local Model');

    await user.click(screen.getByRole('button', { name: /Start Model/ }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'toggle-advisor-server',
      payload: expect.objectContaining({
        provider: 'custom',
        localModelPath: '/models/qwen.gguf',
        mmprojPath: '/models/mmproj.gguf',
        contextWindowTokens: '4096'
      })
    });
    expect(onAction.mock.calls.at(-1)[0].payload).not.toHaveProperty('endpoint');
    expect(onAction.mock.calls.at(-1)[0].payload).not.toHaveProperty('model');
  });

  it('shows the recurring-charge finder and distinguishes import outcomes', async () => {
    const user = userEvent.setup();
    const billsAction = vi.fn();
    const { unmount } = render(
      <BillsRoute
        onAction={billsAction}
        model={makeBillsModel({ header: { ...makeBillsModel().header, scanDisabled: true } })}
      />
    );
    const scanButton = screen.getByRole('button', { name: /Find recurring charges/ });
    expect(scanButton.disabled).toBe(true);
    expect(billsAction).not.toHaveBeenCalled();
    unmount();

    const importAction = vi.fn();
    const preview = render(
      <ImportPreviewModal
        onAction={importAction}
        model={{ canApply: true, rows: [], stats: [], mapping: [] }}
      />
    );
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(importAction).toHaveBeenLastCalledWith({
      type: 'cancel-csv-import-preview',
      payload: {}
    });
    await user.click(screen.getByRole('button', { name: /Apply Ready Rows/ }));
    expect(importAction).toHaveBeenLastCalledWith({
      type: 'apply-csv-import-preview',
      payload: {}
    });
    preview.unmount();

    render(
      <ImportPreviewModal
        onAction={importAction}
        model={{ result: true, canApply: false, rows: [], stats: [], mapping: [] }}
      />
    );
    const modalActions = document.querySelector('.modal-actions');
    await user.click(within(modalActions).getByRole('button', { name: 'Close' }));
    expect(importAction).toHaveBeenLastCalledWith({
      type: 'close-modal',
      payload: {}
    });
  });

  it('routes sidebar navigation through the workbook session reducer', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <AppShell
        initialWorkbook={makeWorkbook()}
        routeId="budgets"
        routeModels={{
          budgets: makeBudgetModel(),
          categories: { currency: 'PHP', categoryRows: [], spendingRows: [] }
        }}
        onAction={onAction}
      />
    );

    await user.click(screen.getByRole('button', { name: 'Categories' }));

    expect(document.querySelector('[data-react-route="categories"]')).not.toBeNull();
    expect(onAction).not.toHaveBeenCalled();
  });
});

it('opens chart details above the dashboard and returns focus to the timeline on Escape', async () => {
  const user = userEvent.setup();
  const { container } = render(<DashboardRoute model={makeDashboardModel('2026-07-08')} />);
  const timeline = screen.getByRole('slider');
  screen.getByRole('button', { name: 'Monthly details' }).focus();
  await user.tab();
  expect(document.activeElement).toBe(timeline);
  fireEvent.change(timeline, { target: { value: '5' } });
  expect(screen.getByRole('tooltip').textContent).toContain('June 2026');
  await user.keyboard('{Enter}');
  const summary = screen.getByRole('dialog');
  expect(container.contains(summary)).toBe(false);
  expect(summary.contains(document.activeElement)).toBe(true);
  expect(within(summary).getByRole('button', { name: /Salary/ })).not.toBeNull();
  await user.click(within(summary).getByRole('button', { name: /outflows/i }));
  expect(within(summary).getByRole('button', { name: /Lunch/ })).not.toBeNull();
  expect(within(summary).queryByRole('button', { name: /Salary/ })).toBeNull();
  await user.keyboard('{Escape}');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(timeline);
});
