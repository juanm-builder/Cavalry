import { describe, expect, it } from 'vitest';
import { mergeWorkbookSnapshots, nextBudgetSheetId } from '@cavalry/finance-core';

const food = { categoryId: 'food', planned: 500, note: 'Groceries' };
const water = { categoryId: 'water', planned: 420 };
const education = { categoryId: 'school', planned: 710.45 };
const item = { id: 'deposit', categoryId: 'rent', kind: 'manual', planned: 1550 };
const sheet = (budgets, budgetLineItems = [], extra = {}) => ({
  id: 'sheet-2026-09',
  name: '2026-09',
  monthKey: '2026-09',
  monthIndex: 8,
  budgets,
  budgetLineItems,
  entries: [],
  ...extra
});
const workbook = (month) => ({ id: 'test', sheets: month ? [month] : [] });
const merge = (base, local, remote, conflictPolicy) =>
  mergeWorkbookSnapshots({
    base: workbook(base),
    local: workbook(local),
    remote: workbook(remote),
    conflictPolicy
  });

describe('monthly plans on two devices', () => {
  it('reserves a stable new month key without reusing any legacy identifier', () => {
    expect(nextBudgetSheetId(workbook(), '2026-09')).toBe('sheet-2026-09');
    expect(nextBudgetSheetId({ sheets: [sheet([]), { id: 'sheet-2026-09-2' }] }, '2026-09')).toBe(
      'sheet-2026-09-3'
    );
    expect(() => nextBudgetSheetId(workbook(), '2026-13')).toThrow();
  });
  it('combines independent new plans without generating a second month', () => {
    const result = merge(undefined, sheet([food]), sheet([water, education]));
    expect(result.ok).toBe(true);
    expect(result.workbook.sheets).toEqual([sheet([food, education, water])]);
    expect(merge(undefined, sheet([water, education]), sheet([food])).workbook).toEqual(
      result.workbook
    );
  });
  it('does not lose a removal when another device adds a category or edits a different plan', () => {
    const updated = { ...water, planned: 212.5 };
    const base = sheet([food, water]);
    const local = sheet([water]);
    const remote = sheet([food, updated, education]);
    const result = merge(base, local, remote, 'prefer_local');
    expect(result.workbook.sheets).toEqual([sheet([updated, education])]);
    expect(base.budgets).toEqual([food, water]);
    expect(remote.budgets).toEqual([food, updated, education]);
    expect(merge(base, remote, local, 'prefer_local').workbook).toEqual(result.workbook);
  });
  it('respects same-category conflict policy and retains the independent change', () => {
    const base = sheet([food]);
    const local = sheet([{ ...food, planned: 520 }]);
    const remote = sheet([{ ...food, planned: 525 }, water]);
    expect(merge(base, local, remote)).toMatchObject({
      ok: false,
      conflicts: [{ path: 'sheets["sheet-2026-09"]' }]
    });
    expect(merge(base, local, remote, 'prefer_local').workbook.sheets).toEqual([
      sheet([{ ...food, planned: 520 }, water])
    ]);
    expect(merge(base, sheet([]), remote, 'prefer_local').workbook.sheets).toEqual([
      sheet([water])
    ]);
  });
  it('keeps itemized amounts independent of edits to other categories and preserves existing item order', () => {
    const entry = { ...item, id: 'bill', categoryId: 'power', recurringItemId: 'tracked' };
    const extra = { ...item, id: 'books', categoryId: 'school' };
    const base = sheet([], [item, entry]);
    const local = sheet([food], [item, entry]);
    const remote = sheet([], [{ ...item, isActive: false }, entry, extra]);
    expect(merge(base, local, remote).workbook.sheets).toEqual([
      sheet([food], [{ ...item, isActive: false }, entry, extra])
    ]);
    expect(merge(undefined, sheet([food]), sheet([], [item])).workbook.sheets).toEqual([
      sheet([food], [item])
    ]);
  });
  it('treats a direct amount and an itemized plan for the same category as a single choice', () => {
    const local = sheet([{ categoryId: 'rent', planned: 123 }]);
    const remote = sheet([water], [item]);
    expect(merge(undefined, local, remote).ok).toBe(false);
    expect(merge(undefined, local, remote, 'prefer_local').workbook.sheets).toEqual([
      sheet([...local.budgets, water])
    ]);
  });
  it.each([
    sheet([food, food]),
    sheet([{ planned: 33 }]),
    sheet([water], [item, item]),
    sheet([food], [{ ...item, categoryId: 'other' }]),
    sheet([food], [item], { monthKey: '2026-10' }),
    sheet([food], [item], { entries: [{ name: 'legacy' }] })
  ])('keeps ambiguous plan structures in review (%#)', (remote) => {
    expect(merge(sheet([], [item]), sheet([education], [item]), remote).ok).toBe(false);
  });
});
