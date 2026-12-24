// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeBasicSpendingWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { deserializeWorkbookFromFile, serializeWorkbookForSave } from '@cavalry/finance-core';
import { runChatRequest } from '../../src/renderer/app/use-cavalry-chat.js';
import { useTransactionController } from '../../src/renderer/features/transactions/transaction-controller.js';
import { decodeChatChanges, replayChatRevision } from '../../src/shared/cavalry-chat-delta.js';

const header = 'date,description,amount,account,category,note,reference';
const first = '2026-09-14,Private cafe,-150,Cash,Food,Private memo,Private reference';
const second = '2026-09-15,Private market,-125,Cash,Food,,';
const csv = [header, first, second, second, 'bad,Private row,-50,Cash,Private field,,'].join('\n');
const action = 'apply_csv_import';
const reload = (book) =>
  deserializeWorkbookFromFile(serializeWorkbookForSave(book, { rejectInvalid: true }).html, {
    rejectInvalid: true
  }).workbook;
const stale = { ok: false, error: { code: 'csv_preview_changed' } };
function harness() {
  const book = reload(makeBasicSpendingWorkbook());
  const workbookRef = { current: book };
  const { result } = renderHook(() =>
    useTransactionController({ workbook: book, modelEnabled: false })
  );
  const dispatch = (type, payload) =>
    act(() => {
      result.current.onAction({ type, payload });
    });
  const select = (text = csv) =>
    dispatch('csv-import-preview', { text, fileName: 'Private file.csv' });
  const cancel = () => dispatch('cancel-csv-import-preview');
  let n = 0;
  const confirmReview = vi.fn(async () => true);
  const chat = vi.fn(async () => ({ ok: true }));
  const commit = vi.fn(async ({ workbook }) => {
    workbookRef.current = reload(workbook);
    return {
      commitStatus: 'committed',
      verificationStatus: 'verified',
      persistence: { durable: true }
    };
  });
  const ports = {
    workbookRef,
    desktop: { getImportPreview: result.current.getImportPreview },
    commit,
    companion: { chat, confirmReview },
    services: {
      now: () => '2026-09-24T13:00:00Z',
      today: () => '2026-09-24',
      createId: (prefix) => prefix + '-' + ++n
    }
  };
  const run = (name, args = {}, revision) =>
    runChatRequest({ name, args, id: 'id', workbookId: book.id, revision }, ports);
  const read = async (offset = 0) =>
    (await run('list_financial_actions', { names: [action], offset })).result.csv_preview;
  async function apply(args, extra = []) {
    const { revision } = (await run('get_workbook_context')).result;
    let response;
    await act(async () => {
      response = await run(
        'apply_financial_actions',
        {
          actions: [{ name: action, arguments: args }, ...extra]
        },
        revision
      );
    });
    return response;
  }
  return {
    book,
    workbookRef,
    result,
    select,
    cancel,
    commit,
    confirmReview,
    chat,
    run,
    read,
    apply
  };
}
afterEach(cleanup);

describe('Chat import of a CSV selected on this Mac', () => {
  it('exposes sanitized preview data only on request and saves a reversible revision for every ready row', async () => {
    const h = harness();
    expect(await h.read()).toEqual({ available: false });
    h.select();
    const catalog = (await h.run('list_financial_actions')).result;
    expect(catalog.actions.some((row) => row.name === action)).toBe(true);
    expect(catalog).not.toHaveProperty('csv_preview');
    const preview = await h.read();
    expect(preview).toMatchObject({
      totalRows: 4,
      readyRows: 2,
      needsReviewRows: 2,
      duplicateWarnings: 1
    });
    expect(preview.rows[0]).toMatchObject({
      id: 'row_2',
      line: 2,
      amount: 150,
      date: '2026-09-14',
      accountId: 'cash',
      categoryId: 'food'
    });
    expect(preview.rows[2].issues).toContain('duplicate_candidate');
    expect(h.confirmReview).not.toHaveBeenCalled();
    expect(h.chat).not.toHaveBeenCalled();
    expect(await h.apply({ previewId: preview.previewId })).toMatchObject({
      ok: true,
      result: { changed: true }
    });
    expect(h.confirmReview).toHaveBeenCalledOnce();
    expect(h.commit).toHaveBeenCalledOnce();
    const { delta, receipt } = h.chat.mock.calls[0][0];
    expect(receipt.actions).toMatchObject([{ name: action, applied: 2, skipped: 2 }]);
    expect(JSON.stringify([preview, receipt, h.confirmReview.mock.calls])).not.toMatch(
      /Private|fileName|\.csv/
    );
    expect(h.result.current.state.importSession).toBeNull();
    expect(await h.read()).toEqual({ available: false });
    expect(await h.apply({ previewId: preview.previewId })).toMatchObject(stale);
    expect(h.workbookRef.current.transactions.at(-2)).toMatchObject({
      description: 'Private cafe',
      note: 'Private memo',
      source: 'csv_import'
    });
    expect(decodeChatChanges(delta)).toHaveLength(2);
    let current = h.workbookRef.current;
    for (const rev of [...delta.revisions].reverse()) {
      const undo = replayChatRevision(current, rev, true);
      expect(undo.conflicts).toEqual([]);
      current = undo.workbook;
    }
    expect(current.transactions).toEqual(h.book.transactions);
  });

  it('rejects held rows, ambiguous IDs, raw file data and combined actions before requesting approval', async () => {
    const h = harness();
    h.select();
    const { previewId } = await h.read();
    for (const args of [
      { rowIds: ['row_4'] },
      { rowIds: ['row_2', 'row_4'] },
      { rowIds: ['row_8'] },
      { rowIds: [] },
      { rowIds: ['row_2', 'row_2'] },
      { text: csv },
      { fileName: '/tmp/demo.csv' },
      { confirmed: true }
    ]) {
      expect(await h.apply({ previewId, ...args })).toMatchObject({ ok: false });
    }
    expect(
      await h.apply({ previewId }, [{ name: 'rename_workbook', arguments: { name: 'Other' } }])
    ).toMatchObject({ ok: false });
    expect(h.confirmReview).not.toHaveBeenCalled();
    h.confirmReview.mockResolvedValueOnce(false);
    expect(await h.apply({ previewId })).toMatchObject({
      ok: false,
      error: { code: 'csv_not_approved' }
    });
    expect(h.chat).not.toHaveBeenCalled();
    expect(h.commit).not.toHaveBeenCalled();
    expect(await h.apply({ previewId, rowIds: ['row_3'] })).toMatchObject({ ok: true });
    expect(h.workbookRef.current.transactions).toHaveLength(h.book.transactions.length + 1);
    expect(h.workbookRef.current.transactions.at(-1).description).toBe('Private market');
  });

  it('rejects replaced previews, workbook revisions and cancellation during confirmation or recovery', async () => {
    const h = harness();
    h.select();
    const { previewId } = await h.read();
    h.select();
    expect(await h.apply({ previewId })).toMatchObject(stale);
    const fresh = { previewId: (await h.read()).previewId };
    h.confirmReview.mockImplementationOnce(async () => {
      h.cancel();
      return true;
    });
    expect(await h.apply(fresh)).toMatchObject(stale);
    expect(h.chat).not.toHaveBeenCalled();
    h.select();
    h.chat.mockImplementationOnce(async () => {
      h.select();
      return { ok: true };
    });
    const replaced = { previewId: (await h.read()).previewId };
    expect(await h.apply(replaced)).toMatchObject(stale);
    expect((await h.read()).previewId).not.toBe(replaced.previewId);
    const last = await h.read();
    h.workbookRef.current = { ...h.book };
    expect(await h.read()).toEqual({ available: false });
    expect(await h.apply({ previewId: last.previewId })).toMatchObject(stale);
    expect(h.commit).not.toHaveBeenCalled();
  });

  it('paginates large previews, enforces the journal limit, and never reuses an uncertain save', async () => {
    const h = harness();
    h.select(
      [
        header,
        ...Array.from(
          { length: 101 },
          (_, n) => '2026-09-14,Row ' + n + ',-' + (n + 1) + ',Cash,Food,,'
        )
      ].join('\n')
    );
    const { previewId, readyRows, next_offset } = await h.read();
    expect(readyRows).toBe(101);
    expect(next_offset).toBe(50);
    expect((await h.read(100)).rows).toHaveLength(1);
    expect(await h.apply({ previewId })).toMatchObject({ ok: false });
    expect(h.confirmReview).not.toHaveBeenCalled();
    h.chat.mockResolvedValueOnce({ ok: false, error: { code: 'recovery_failed' } });
    const args = { previewId, rowIds: ['row_2'] };
    expect(await h.apply(args)).toMatchObject({ ok: false, error: { code: 'recovery_failed' } });
    expect(h.commit).not.toHaveBeenCalled();
    h.commit.mockResolvedValueOnce({});
    expect(await h.apply(args)).toMatchObject({ ok: false, error: { code: 'save_uncertain' } });
    expect(await h.apply(args)).toMatchObject(stale);
    expect(h.commit).toHaveBeenCalledOnce();
  });
});
