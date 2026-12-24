import { applyCsvImportPreviewCommand } from '../import-export/import-export-controller.js';
import { fail, invalid, shape, textField } from './cavalry-chat-plan-support.js';
import { chatLabel } from './cavalry-chat-reads.js';

export const csvStale = () =>
  fail(
    'csv_preview_changed',
    'Select the CSV in Cavalry and review its current preview before applying rows.'
  );

// Only project normalized fields from a preview the user opened in Cavalry.
// Headers, file names, references, notes, free text and raw errors stay local.
export function csvDetails(workbook, names, { desktop, offset }) {
  if (!names.includes('apply_csv_import')) return {};
  const pending = desktop?.getImportPreview?.(workbook);
  if (!pending) return { csv_preview: { available: false } };
  const { rows, parseIssues, summary } = pending.session.preview;
  const items = rows
    .slice(offset, offset + 50)
    .map(({ id, sourceLineNumber, status, issues, fields }) => ({
      id,
      line: sourceLineNumber,
      status,
      issues: issues.map((issue) => issue.code),
      date: fields.date,
      amount: fields.amount,
      currency: /^[A-Z]{3}$/.test(fields.currency) ? fields.currency : undefined,
      accountId: fields.primaryAccountId,
      categoryId: fields.categoryId
    }));
  return {
    csv_preview: {
      available: true,
      previewId: pending.previewId,
      totalRows: rows.length,
      readyRows: summary.readyRows,
      needsReviewRows: summary.needsReviewRows,
      duplicateWarnings: summary.duplicateWarnings,
      parseErrors: parseIssues
        .filter((issue) => issue.severity === 'error')
        .map((issue) => issue.code),
      rows: items,
      next_offset: offset + items.length < rows.length ? offset + items.length : null
    }
  };
}

async function applyCsv(
  workbook,
  { previewId, rowIds },
  { desktop, confirmReview, services, isCurrent }
) {
  const pending = desktop?.getImportPreview?.(workbook);
  if (!pending || pending.previewId !== previewId) return csvStale();
  const { session, guard } = pending;
  const selected = rowIds && new Set(rowIds);
  const rows = session.preview.rows.filter((row) =>
    selected ? selected.has(row.id) : row.status === 'ready'
  );
  if (
    !rows.length ||
    rows.length > 100 ||
    (selected && selected.size !== rows.length) ||
    rows.some((row) => row.status !== 'ready')
  )
    return invalid(
      'Select 1–100 ready row IDs from the current preview. Review warnings and duplicates on the Mac.'
    );
  const result = applyCsvImportPreviewCommand(workbook, session, {
    rowIds,
    createId: services.createId
  });
  if (!result.ok || result.importResult.appliedCount !== rows.length)
    return fail(
      'csv_import_invalid',
      'Cavalry could not validate the selected rows. Check the preview on the Mac.'
    );
  const lines = rows.map((row) => row.sourceLineNumber).join(', ');
  const title = chatLabel(workbook.name).replace(/[\r\n\u2028\u2029]/g, ' ');
  if (
    !confirmReview ||
    (await confirmReview(
      'ChatGPT requested a CSV import into ' +
        title +
        '.\n\nSource lines ' +
        lines +
        '\n\nImport ' +
        rows.length +
        ' ready row(s) from the current preview and skip ' +
        result.importResult.skippedCount +
        '?'
    )) !== true
  )
    return fail('csv_not_approved', 'The CSV import was not approved on the Mac.');
  if (!guard.isCurrent() || !isCurrent()) return csvStale();
  // Core appends exactly the selected transactions. Keep one reversible patch
  // per row, while saving and verifying the batch as one durable commit.
  let staged = workbook;
  const changes = result.importResult.transactions.map((tx) => {
    const before = staged;
    staged = { ...before, transactions: [...before.transactions, tx] };
    return { before, after: staged, transactionId: tx.id };
  });
  return {
    ok: true,
    workbook: staged,
    changes,
    csvGuard: guard,
    summary: {
      applied: rows.length,
      skipped: result.importResult.skippedCount,
      transactionIds: result.importResult.transactionIds
    }
  };
}

export const csvActions = {
  apply_csv_import: {
    description:
      'Inspect an open CSV preview, then import up to 100 ready rows on explicit request. Send this action alone. Requires approval on the Mac and closes the preview. Use desktop_action import-csv to select a file.',
    parameters: shape(
      {
        previewId: textField('Exact previewId from csv_preview.'),
        rowIds: {
          type: 'array',
          items: textField('Exact ready row ID.'),
          uniqueItems: true,
          minItems: 1,
          maxItems: 100,
          description: 'Select specific rows. Omit to apply all ready rows, up to 100.'
        }
      },
      ['previewId']
    ),
    run: applyCsv
  }
};
