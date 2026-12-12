import { describe, expect, it } from 'vitest';

import { exportTransactionsCsv } from '@cavalry/finance-core/application/import-export/export-service.js';
import { applyImportPreview } from '@cavalry/finance-core/application/import-export/import-apply-service.js';
import { buildImportPreview } from '@cavalry/finance-core/application/import-export/import-preview-service.js';
import {
  buildManualLedgerTransaction,
  summarizeLedgerActivity
} from '@cavalry/finance-core/domain/ledger/transactions.js';
import { cloneFixture, makeIncomeAndExpenseWorkbook } from '../fixtures/core-workbook-fixtures.js';

describe('import/export roundtrip', () => {
  it('roundtrips exported income and expense rows through preview and explicit apply', () => {
    const source = cloneFixture(makeIncomeAndExpenseWorkbook());
    const csv = exportTransactionsCsv(source, { excludeTransfers: true });
    const target = cloneFixture(source);
    target.transactions = [];

    const preview = buildImportPreview(target, csv);
    const result = applyImportPreview(target, preview);
    const sourceSummary = summarizeLedgerActivity(source);
    const targetSummary = summarizeLedgerActivity(target);

    expect(preview.summary.readyRows).toBe(source.transactions.length);
    expect(result.appliedCount).toBe(source.transactions.length);
    expect(target.transactions).toHaveLength(source.transactions.length);
    expect(targetSummary.income).toBe(sourceSummary.income);
    expect(targetSummary.expense).toBe(sourceSummary.expense);
    expect(targetSummary.net).toBe(sourceSummary.net);
  });

  it('keeps the recorded transaction rate when the receiving workbook uses a different default', () => {
    const source = makeIncomeAndExpenseWorkbook();
    const target = cloneFixture(source);
    target.transactions = [];
    target.settings.usdToBaseRate = 61;
    const purchase = buildManualLedgerTransaction(source, {
      template: 'expense_paid',
      date: '2026-06-02',
      amount: 100,
      currency: 'USD',
      fxRateToBase: 57.1234,
      primaryAccountId: 'cash',
      categoryId: 'food'
    });
    source.transactions = [purchase];
    const preview = buildImportPreview(target, exportTransactionsCsv(source));
    const result = applyImportPreview(target, preview);
    expect(result.transactions[0]).toMatchObject({ fxRateToBase: 57.1234, baseAmount: 5712.34 });
  });

  it('requires review of a malformed stored rate even if a default exists', () => {
    const preview = buildImportPreview(
      makeIncomeAndExpenseWorkbook(),
      'date,amount,currency,account,category,fx_rate_to_base\n2026-06-02,100,USD,Cash,Food,"57,12"'
    );
    expect(preview.summary.readyRows).toBe(0);
    expect(preview.rows[0].issues[0].code).toBe('invalid_fx_rate');
  });

  it.each(['cash', 'credit-card'])(
    'preserves a merchant refund and its receiving account on %s',
    (accountId) => {
      const source = makeIncomeAndExpenseWorkbook();
      const fields = {
        date: '2026-06-02',
        description: 'Coffee',
        amount: 100,
        primaryAccountId: accountId,
        categoryId: 'food'
      };
      const purchase = buildManualLedgerTransaction(source, {
        ...fields,
        template: accountId === 'cash' ? 'expense_paid' : 'expense_charged'
      });
      const refund = buildManualLedgerTransaction(
        source,
        { ...fields, template: 'merchant_refund' },
        null,
        1
      );
      source.transactions = [refund];
      const target = cloneFixture(source);
      target.transactions = [purchase];
      const csv = exportTransactionsCsv(source);
      const preview = buildImportPreview(target, csv);

      expect(preview.summary.readyRows).toBe(1);
      const { transactions } = applyImportPreview(target, preview);
      expect(transactions[0].template).toBe('merchant_refund');
      expect(transactions[0].lines[0]).toMatchObject({
        accountId,
        direction: 'debit',
        amount: 100
      });
      expect(summarizeLedgerActivity(target).expense).toBe(0);
      expect(buildImportPreview(target, csv).summary.duplicateWarnings).toBe(1);
    }
  );
});
