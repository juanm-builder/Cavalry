import { describe, expect, it, vi } from 'vitest';
import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { createBillsController } from '../../src/renderer/features/recurring/bills-controller.js';
import {
  buildBillsRouteBaseModel,
  buildBillsRouteModel
} from '../../src/renderer/features/recurring/bills-route-model.js';

const clock = { currentDate: '2026-12-26' };

function schedule(id, anchorDate, amount, overrides = {}) {
  return {
    id,
    kind: 'subscription',
    name: id,
    categoryId: 'subscriptions',
    accountId: 'credit-card',
    frequency: 'Monthly',
    currency: 'PHP',
    amount,
    anchorDate,
    ...overrides
  };
}

function charge(name, date, amount) {
  return {
    id: name + '-' + date,
    date,
    template: 'expense_charged',
    description: name,
    categoryId: 'subscriptions',
    originalCurrency: 'PHP',
    amount,
    baseAmount: amount,
    lines: [
      { accountId: 'subscriptions-expense', direction: 'debit', amount, baseAmount: amount },
      { accountId: 'credit-card', direction: 'credit', amount, baseAmount: amount }
    ]
  };
}

function workbookWith(items, transactions = []) {
  return {
    ...makeIncomeAndExpenseWorkbook(),
    sheets: [{ id: 'december', monthIndex: 11 }],
    recurringItems: items,
    transactions
  };
}

describe('Bills agenda', () => {
  it('separates outstanding, forecast and actually charged amounts at year end', () => {
    const workbook = workbookWith(
      [
        schedule('Streaming', '2026-10-04', 9990),
        schedule('Hosting', '2026-12-23', 1235),
        schedule('Archived', '2026-12-15', 20, { isActive: false })
      ],
      [charge('Streaming', '2026-12-06', 9990)]
    );
    const original = structuredClone(workbook);
    const model = buildBillsRouteModel(workbook, {}, clock);
    expect(model.view).toBe('agenda');
    expect(model.agenda).toMatchObject({
      startDate: '2026-12-27',
      endDate: '2027-01-25',
      days: 30,
      upcomingTotalCopy: '₱11,225.00',
      recordedTotalCopy: '₱9,990.00',
      reviewRows: [
        { name: 'Hosting', status: 'Expected charge not recorded', sheetId: 'december' }
      ],
      upcomingRows: [
        {
          name: 'Streaming',
          dueDate: '2027-01-04',
          sheetId: '',
          actions: { canPay: false, canEdit: true }
        },
        { name: 'Hosting', dueDate: '2027-01-23', sheetId: '', actions: { canPay: false } }
      ],
      recordedRows: [
        {
          name: 'Streaming',
          dueDate: '2026-12-04',
          recordedDate: '2026-12-06',
          reconciliation: { statusLabel: 'Charged' }
        }
      ]
    });
    expect(model.rows).toHaveLength(2);
    expect(model.overview.map(({ value }) => value)).toEqual([
      '₱11,225.00',
      '₱9,990.00',
      '₱1,235.00'
    ]);
    expect(workbook).toEqual(original);
  });

  it('keeps overdue bills and payments due today in the review filter in both views', () => {
    const details = { kind: 'bill', accountId: 'cash', frequency: 'One-time' };
    const workbook = workbookWith([
      schedule('Yesterday', '2026-12-25', 10, details),
      schedule('Today', '2026-12-26', 20, details),
      schedule('Tomorrow', '2026-12-27', 30, details)
    ]);
    for (const view of ['agenda', 'month']) {
      const model = buildBillsRouteModel(workbook, { status: 'attention', view }, clock);
      const visible = model.agenda ? model.agenda.reviewRows : model.rows;
      expect(visible.map((row) => row.name)).toEqual(['Yesterday', 'Today']);
      expect(model.overview[2].value).toBe('₱30.00');
    }
  });

  it('reuses one reconciliation pass across all four inclusive windows, filters and page changes', () => {
    const workbook = workbookWith([
      schedule('Today', '2026-12-26', 10, { frequency: 'One-time' }),
      schedule('Start', '2026-12-27', 100, { frequency: 'One-time' }),
      schedule('Weekly', '2027-01-02', 7, { frequency: 'Weekly', endDate: '2027-01-09' }),
      schedule('Future', '2027-01-25', 12, {
        scheduleChanges: { '2027-02': { anchorDate: '2027-02-24', amount: 36 } }
      }),
      schedule('Too late', '2027-02-25', 10)
    ]);
    const buildBaseModel = vi.fn(buildBillsRouteBaseModel);
    const controller = createBillsController({ ...clock, buildBaseModel });
    const agenda = (agendaDays, state = {}) =>
      controller.buildModel(workbook, { agendaDays, ...state }).agenda;
    expect(agenda(7)).toMatchObject({
      reviewRows: [{ name: 'Today' }],
      upcomingRows: [
        { name: 'Start', sheetId: 'december', actions: { canPay: true } },
        { name: 'Weekly' }
      ]
    });
    expect(agenda(14)).toMatchObject({ upcomingCount: 3, upcomingTotalCopy: '₱114.00' });
    expect(agenda(30)).toMatchObject({ upcomingCount: 4, upcomingTotalCopy: '₱126.00' });
    expect(agenda(60, { rowsPerPage: 5, page: 2 })).toMatchObject({
      upcomingTotalCopy: '₱162.00',
      upcomingRows: [{ dueDate: '2027-02-24', amount: 36 }],
      pagination: { rowCount: 6, currentPage: 2, totalPages: 2 }
    });
    expect(agenda('60', { search: 'future', sort: 'amount' })).toMatchObject({
      upcomingTotalCopy: '₱48.00',
      upcomingRows: [{ amount: 36 }, { amount: 12 }],
      reviewRows: []
    });
    expect(agenda(45).days).toBe(30);
    expect(buildBaseModel).toHaveBeenCalledTimes(1);
    const month = controller.buildModel(workbook, { sheetId: 'december', agendaDays: 7 });
    expect(month).toMatchObject({ view: 'month', agenda: null, agendaDays: 7, rowCount: 2 });
    expect(buildBaseModel).toHaveBeenCalledTimes(2);
  });

  it('uses the correct sheet, month overrides and FX rates, excluding unresolved currencies', () => {
    const workbook = workbookWith([
      schedule('Foreign', '2026-12-30', 10, {
        currency: 'USD',
        monthOverrides: { '2027-01': { amount: 20 } }
      }),
      schedule('Missing rate', '2027-01-08', 49, { currency: 'EUR', frequency: 'One-time' }),
      schedule('Paused', '2027-01-29', 50, { monthOverrides: { '2027-01': { isActive: false } } })
    ]);
    workbook.sheets.push({ id: 'january', monthKey: '2027-01' });
    workbook.settings = { usdToBaseRate: 58 };
    workbook.fxRates = [];
    const model = buildBillsRouteModel(workbook, { agendaDays: 60 }, clock);
    expect(model.agenda).toMatchObject({
      unresolvedFxCount: 1,
      upcomingTotalCopy: '₱1,740.00',
      upcomingRows: [
        { amount: 580, sheetId: 'december' },
        { baseAmountVerified: false, sheetId: 'january' },
        {
          amount: 1160,
          sheetId: 'january',
          actions: { canPay: true },
          editorValues: { amount: '10' }
        }
      ]
    });
  });

  it.each(['agenda', 'month'])(
    'keeps tomorrow’s payment out of today’s %s and settles on its posting date',
    (view) => {
      const later = {
        ...charge('Streaming', '2026-12-27', 65),
        recurringItemId: 'Streaming',
        recurringOccurrenceDate: '2026-12-27'
      };
      const book = workbookWith(
        [schedule('Streaming', '2026-12-27', 65, { frequency: 'One-time' })],
        [later]
      );
      book.recurringReconciliations = [
        {
          id: 'later-payment',
          recurringItemId: 'Streaming',
          occurrenceDate: '2026-12-27',
          transactionId: later.id,
          decision: 'matched',
          method: 'manual',
          allocatedBaseAmount: later.amount
        }
      ];
      const original = structuredClone(book);
      const before = buildBillsRouteModel(book, { view }, clock);
      const after = buildBillsRouteModel(book, { view }, { currentDate: '2026-12-27' });
      expect(before.rows).toMatchObject([
        { name: 'Streaming', status: 'Upcoming', reconciliation: { state: 'unmatched' } }
      ]);
      expect(after.rows).toMatchObject([
        { name: 'Streaming', status: 'Paid', recordedAmountCopy: '₱65.00' }
      ]);
      if (view === 'agenda') {
        expect(before.agenda).toMatchObject({
          upcomingTotalCopy: '₱65.00',
          recordedTotalCopy: '₱0.00',
          upcomingCount: 1,
          recordedCount: 0
        });
        expect(after.agenda).toMatchObject({
          upcomingTotalCopy: '₱0.00',
          recordedTotalCopy: '₱65.00',
          upcomingCount: 0,
          recordedCount: 1
        });
      }
      expect(book).toEqual(original);
    }
  );

  it('does not turn a partial payment into a full settlement before the final installment posts', () => {
    const payments = [charge('Service', '2026-12-23', 35), charge('Service', '2026-12-28', 65)];
    const book = workbookWith(
      [schedule('Service', '2026-12-24', 100, { frequency: 'One-time' })],
      payments
    );
    book.recurringReconciliations = payments.map((payment) => ({
      id: 'match-' + payment.id,
      recurringItemId: 'Service',
      occurrenceDate: '2026-12-24',
      transactionId: payment.id,
      decision: 'matched',
      method: 'manual',
      allocatedBaseAmount: payment.amount
    }));
    const current = buildBillsRouteModel(book, {}, clock).agenda;
    expect(current).toMatchObject({
      recordedTotalCopy: '₱35.00',
      reviewRows: [{ status: 'Partial', remainingAmount: 65, recordedDate: '2026-12-23' }],
      recordedRows: []
    });
    const next = buildBillsRouteModel(book, {}, { currentDate: '2026-12-28' }).agenda;
    expect(next).toMatchObject({
      recordedTotalCopy: '₱100.00',
      recordedRows: [{ status: 'Paid' }],
      reviewRows: []
    });
  });

  it('excludes a future unlinked charge from candidate suggestions until its date arrives', () => {
    const book = workbookWith(
      [schedule('Service', '2026-12-27', 100, { frequency: 'One-time' })],
      [charge('Service', '2026-12-27', 100)]
    );
    expect(buildBillsRouteModel(book, {}, clock).agenda.upcomingRows).toMatchObject([
      {
        name: 'Service',
        status: 'Upcoming',
        possibleTransaction: null,
        reconciliation: { state: 'unmatched' }
      }
    ]);
    expect(
      buildBillsRouteModel(book, {}, { currentDate: '2026-12-27' }).agenda.recordedRows
    ).toMatchObject([{ name: 'Service', status: 'Paid' }]);
  });

  it('handles late and early charges by posting date, including an unsheeted renewal beyond the selected range', () => {
    const workbook = workbookWith(
      [
        schedule('Prior', '2026-11-30', 200, { frequency: 'One-time' }),
        schedule('Later', '2027-01-03', 600, { frequency: 'One-time' })
      ],
      [
        charge('Prior', '2026-12-01', 200),
        {
          ...charge('Later', '2026-12-26', 600),
          recurringItemId: 'Later',
          recurringOccurrenceDate: '2027-01-03'
        }
      ]
    );
    workbook.sheets.push({ id: 'november', monthIndex: 10 });
    const { agenda } = buildBillsRouteModel(workbook, { agendaDays: 7 }, clock);
    expect(agenda).toMatchObject({
      recordedRows: [
        { name: 'Later', recordedDate: '2026-12-26', sheetId: '' },
        { name: 'Prior', recordedDate: '2026-12-01', sheetId: 'november' }
      ],
      recordedTotalCopy: '₱800.00',
      upcomingRows: [],
      reviewRows: []
    });
  });

  it('never spends a single payment twice when weekly dates compete across a year boundary', () => {
    const workbook = workbookWith(
      [schedule('Weekly', '2026-12-30', 100, { frequency: 'Weekly' })],
      [charge('Weekly', '2026-12-31', 100)]
    );
    const { agenda } = buildBillsRouteModel(
      workbook,
      { agendaDays: 7 },
      { currentDate: '2026-12-31' }
    );
    expect(agenda).toMatchObject({
      recordedRows: [],
      reviewRows: [
        { status: 'Review match', sheetId: 'december', actions: { canPay: false } },
        { status: 'Review match', sheetId: '', actions: { canPay: false } }
      ]
    });
  });

  it('shows a settled installment once and only adds payments made this month', () => {
    const payments = [
      charge('Hosting', '2026-11-30', 40),
      charge('Hosting', '2026-12-03', 35),
      charge('Hosting', '2026-12-01', 25)
    ];
    const workbook = workbookWith(
      [schedule('Hosting', '2026-12-01', 100, { frequency: 'One-time' })],
      payments
    );
    workbook.recurringReconciliations = payments.map((payment) => ({
      id: 'payment-' + payment.id,
      recurringItemId: 'Hosting',
      occurrenceDate: '2026-12-01',
      transactionId: payment.id,
      decision: 'matched',
      method: 'manual',
      allocatedBaseAmount: payment.amount
    }));
    expect(buildBillsRouteModel(workbook, {}, clock).agenda).toMatchObject({
      recordedRows: [
        {
          name: 'Hosting',
          recordedAmountCopy: '₱60.00',
          excessAmount: 0,
          recordedDate: '2026-12-03',
          transaction: { id: payments[1].id }
        }
      ],
      recordedTotalCopy: '₱60.00'
    });
    expect(buildBillsRouteModel(workbook, { view: 'month' }, clock).rows).toMatchObject([
      { name: 'Hosting', status: 'Paid', recordedAmountCopy: '₱100.00' }
    ]);
  });

  it('distinguishes multiple full payments from settled installments in agenda and month views', () => {
    const payments = [charge('Hosting', '2026-12-04', 100), charge('Hosting', '2026-12-05', 100)];
    const book = workbookWith(
      [schedule('Hosting', '2026-12-04', 100, { frequency: 'One-time' })],
      payments
    );
    book.recurringReconciliations = payments.map((payment) => ({
      id: 'part-' + payment.id,
      transactionId: payment.id,
      recurringItemId: 'Hosting',
      occurrenceDate: '2026-12-04',
      decision: 'matched',
      method: 'explicit',
      allocatedBaseAmount: 100
    }));
    const before = structuredClone(book);
    const agenda = buildBillsRouteModel(book, { status: 'attention' }, clock).agenda;
    expect(agenda).toMatchObject({
      excessCount: 1,
      recordedTotalCopy: '₱200.00',
      recordedRows: [
        {
          excessAmount: 100,
          actions: { canPay: false },
          reconciliation: { statusLabel: 'Check 2 entries', excessCopy: '₱100.00' }
        }
      ]
    });
    expect(agenda.recordedRows[0].reconciliation.entries.map((e) => e.id).sort()).toEqual(
      payments.map((p) => p.id)
    );
    const month = buildBillsRouteModel(book, { view: 'month', status: 'attention' }, clock);
    expect(month.overview.map((item) => item.value)).toEqual(['₱100.00', '₱200.00', '₱100.00']);
    expect(month.rows).toHaveLength(1);
    expect(buildBillsRouteModel(book, { status: 'due' }, clock).agenda.recordedCount).toBe(0);
    expect(book).toEqual(before);
  });

  it('finds late settlements without a budget sheet and explicit prepayments beyond 60 days', () => {
    const workbook = workbookWith(
      [
        schedule('Prior', '2026-11-30', 200, { frequency: 'One-time' }),
        schedule('Advance', '2027-04-15', 900, { frequency: 'One-time' })
      ],
      [
        charge('Prior', '2026-12-01', 200),
        {
          ...charge('Advance', '2026-12-23', 900),
          recurringItemId: 'Advance',
          recurringOccurrenceId: 'Advance:2027-04-15:0'
        }
      ]
    );
    expect(buildBillsRouteModel(workbook, {}, clock).agenda).toMatchObject({
      recordedRows: [
        { name: 'Advance', recordedDate: '2026-12-23', sheetId: '' },
        { name: 'Prior', recordedDate: '2026-12-01', sheetId: '' }
      ],
      recordedTotalCopy: '₱1,100.00'
    });
  });

  it('keeps partial settlements in review and exposes only the remaining payment', () => {
    const payment = charge('Hosting', '2026-12-21', 40);
    const workbook = workbookWith([schedule('Hosting', '2026-12-20', 100)], [payment]);
    workbook.recurringReconciliations = [
      {
        id: 'payment-record',
        recurringItemId: 'Hosting',
        occurrenceDate: '2026-12-20',
        transactionId: payment.id,
        decision: 'matched',
        method: 'manual',
        allocatedBaseAmount: 40
      }
    ];
    const { agenda } = buildBillsRouteModel(workbook, { status: 'partial' }, clock);
    expect(agenda).toMatchObject({
      partialCount: 1,
      partialTotalCopy: '₱40.00',
      recordedTotalCopy: '₱40.00',
      recordedRows: [],
      upcomingRows: [],
      reviewRows: [
        {
          status: 'Partial',
          paymentAmount: 60,
          recordedAmount: 40,
          recordedDate: '2026-12-21',
          dueAmountCopy: '₱60.00',
          actions: { canPay: true, canOpenTransaction: true }
        }
      ]
    });
  });

  it('keeps monthly data accessible when no sheets exist', () => {
    const workbook = workbookWith([schedule('Hosting', '2026-12-20', 100)]);
    workbook.sheets = [];
    expect(buildBillsRouteModel(workbook, {}, clock)).toMatchObject({
      view: 'month',
      agenda: null,
      rows: [],
      header: { sheetId: '' }
    });
  });
});
