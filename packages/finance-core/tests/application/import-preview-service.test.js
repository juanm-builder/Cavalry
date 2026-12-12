import { describe, expect, it } from 'vitest';

import { buildImportPreview } from '@cavalry/finance-core/application/import-export/import-preview-service.js';
import {
  cloneFixture,
  makeIncomeAndExpenseWorkbook,
  makeMinimalWorkbook
} from '../fixtures/core-workbook-fixtures.js';

describe('import preview service', () => {
  it('builds ready transaction previews without mutating the workbook', () => {
    const workbook = cloneFixture(makeMinimalWorkbook());
    const before = JSON.stringify(workbook);
    const preview = buildImportPreview(
      workbook,
      ['date,description,amount,account,category', '2026-06-02,Coffee,-250,Cash,Food'].join('\n')
    );

    expect(JSON.stringify(workbook)).toBe(before);
    expect(preview.summary.readyRows).toBe(1);
    expect(preview.rows[0].status).toBe('ready');
    expect(preview.rows[0].transaction.template).toBe('expense_paid');
    expect(preview.rows[0].transaction.lines).toHaveLength(2);
  });

  it('requires review for duplicate candidates before apply', () => {
    const workbook = cloneFixture(makeIncomeAndExpenseWorkbook());
    const preview = buildImportPreview(
      workbook,
      [
        'date,description,amount,account,category,template',
        '2026-06-01,Salary,50000,Bank,Salary,income_received'
      ].join('\n')
    );

    expect(preview.summary.readyRows).toBe(0);
    expect(preview.summary.needsReviewRows).toBe(1);
    expect(preview.summary.duplicateWarnings).toBe(1);
    expect(preview.rows[0].issues.some((issue) => issue.code === 'duplicate_candidate')).toBe(true);
  });

  it('keeps ambiguous or missing references out of the ready set', () => {
    const workbook = cloneFixture(makeMinimalWorkbook());
    workbook.accounts.push({
      id: 'cash-2',
      name: 'Cash',
      group: 'asset',
      currency: 'PHP',
      isActive: true
    });
    const preview = buildImportPreview(
      workbook,
      [
        'date,description,amount,account,category',
        '2026-06-03,Snack,-100,Cash,Food',
        '2026-06-04,Unknown,-100,No Match,Food'
      ].join('\n')
    );

    expect(preview.summary.readyRows).toBe(0);
    expect(preview.summary.needsReviewRows).toBe(2);
    expect(preview.rows[0].issues.some((issue) => issue.code === 'account_ambiguous')).toBe(true);
    expect(preview.rows[1].issues.some((issue) => issue.code === 'account_not_found')).toBe(true);
  });

  it('uses debit and credit columns to derive expense and income direction', () => {
    const workbook = cloneFixture(makeIncomeAndExpenseWorkbook());
    workbook.transactions = [];
    const preview = buildImportPreview(
      workbook,
      [
        'date,description,debit,credit,account,category',
        '2026-06-05,Lunch,300,,Cash,Food',
        '2026-06-06,Payday,,50000,Bank,Salary'
      ].join('\n')
    );

    expect(preview.summary.readyRows).toBe(2);
    expect(preview.rows.map((row) => row.transaction.template)).toEqual([
      'expense_paid',
      'income_received'
    ]);
  });

  it('checks leap years and calendar dates in both accepted date formats', () => {
    const preview = buildImportPreview(
      makeMinimalWorkbook(),
      [
        'date,description,amount,account,category',
        '2026-02-29,Coffee,-100,Cash,Food',
        '4/31/2026,Lunch,-200,Cash,Food',
        '2/29/2024,Dinner,-300,Cash,Food'
      ].join('\n')
    );

    expect(preview.summary.readyRows).toBe(1);
    expect(preview.rows[0].issues[0].code).toBe('date_invalid');
    expect(preview.rows[1].issues[0].code).toBe('date_invalid');
    expect(preview.rows[2].transaction.date).toBe('2024-02-29');
  });

  it('holds conflicting amounts and categories for review instead of reversing their direction', () => {
    const preview = buildImportPreview(
      makeIncomeAndExpenseWorkbook(),
      [
        'date,description,debit,credit,amount,account,category',
        '2026-06-02,Coffee,,100,,Cash,Food',
        '2026-06-02,Payday,100,,,Bank,Salary',
        '2026-06-02,Payday,,,-100,Bank,Salary',
        '2026-06-02,Payday,-1,100,,Bank,Salary'
      ].join('\n')
    );

    expect(preview.summary.readyRows).toBe(0);
    expect(preview.rows.map((row) => row.issues[0].code)).toEqual([
      'amount_direction_mismatch',
      'amount_direction_mismatch',
      'amount_direction_mismatch',
      'invalid_debit'
    ]);
  });

  it('flags repeats in the file while preserving distinct references, currencies and source IDs', () => {
    const preview = buildImportPreview(
      makeMinimalWorkbook(),
      [
        'date,description,amount,account,category,currency,transaction_id,reference',
        '2026-06-02,Coffee,-10,Cash,Food,PHP,,',
        '2026-06-02,coffee,-10,Cash,Food,PHP,,',
        '2026-06-02,Coffee,-10,Cash,Food,USD,,',
        '2026-06-02,Coffee,-10,Cash,Food,PHP,,receipt',
        '2026-06-02,Coffee,-10,Cash,Food,PHP,t1,',
        '2026-06-02,Coffee,-10,Cash,Food,PHP,t2,',
        '2026-06-02,Coffee,-10,Cash,Food,PHP,t2,'
      ].join('\n')
    );

    expect(preview.summary).toMatchObject({ readyRows: 5, duplicateWarnings: 2 });
    expect(preview.rows[1].issues[0]).toMatchObject({ code: 'duplicate_candidate', lineNumber: 2 });
    expect(preview.rows[6].issues[0]).toMatchObject({ code: 'duplicate_candidate', lineNumber: 7 });
  });

  it('rejects a category pointing to a missing ledger account', () => {
    const workbook = makeMinimalWorkbook();
    workbook.categories[0].linkedAccountId = 'deleted';
    const preview = buildImportPreview(
      workbook,
      'date,amount,account,category\n2026-06-02,-10,Cash,Food'
    );
    expect(preview.summary.readyRows).toBe(0);
    expect(preview.rows[0].issues[0].code).toBe('category_missing_linked_account');
  });
});
