import { buildDraftReviewFeatureModel } from '../drafts/draft-review-controller.js';
import { readNotesDraft } from '../notes/notes-draft-storage.js';
import { asArray, asText, clampInteger } from '../assistant/cavalry-assistant-tool-definitions.js';
import { envelope, failure } from '../assistant/cavalry-assistant-command-result-support.js';

export const WORKBOOK_RECORD_SECTIONS = [
  'notes_text',
  'notes_entries',
  'draft_review',
  'checkpoints',
  'exchange_rates',
  'bill_payment_links'
];

function projectFields(record, fields) {
  return Object.fromEntries(
    fields
      .filter((key) => ['string', 'number', 'boolean'].includes(typeof record?.[key]))
      .map((key) => [key, record[key]])
  );
}

const NOTE_ENTRY_FIELDS = [
  'id',
  'sourceText',
  'date',
  'description',
  'amount',
  'currency',
  'template',
  'transactionId',
  'primaryAccountId',
  'secondaryAccountId',
  'categoryId',
  'counterpartyId'
];

function noteRecords(workbook, section) {
  const draft = readNotesDraft(workbook);
  if (draft.loadFailed) return null;
  if (section === 'notes_text') {
    // A single very long note can be retrieved across pages, including unreviewed text.
    const text = String(draft.text || '');
    const chunks = [];
    for (let offset = 0; offset < text.length; offset += 2000) {
      chunks.push({ offset, text: text.slice(offset, offset + 2000) });
    }
    return chunks;
  }
  return draft.entries.map((entry) => ({
    ...projectFields(entry, NOTE_ENTRY_FIELDS),
    status: entry.transactionId ? 'posted' : 'draft'
  }));
}

const DRAFT_FINANCE_FIELDS = new Set([
  'name',
  'description',
  'amount',
  'currency',
  'baseAmount',
  'date',
  'template',
  'categoryId',
  'categoryName',
  'accountId',
  'primaryAccountId',
  'secondaryAccountId',
  'accountName',
  'counterpartyId',
  'counterpartyName',
  'dueDate',
  'frequency',
  'planned',
  'month',
  'note'
]);

function draftReviewRows(workbook) {
  const review = buildDraftReviewFeatureModel(workbook, { showAll: true });
  return review.queueItems.flatMap((item) =>
    item.drafts.map((draft) => ({
      groupTitle: item.title,
      ...projectFields(draft, ['id', 'title', 'type', 'status', 'summary', 'ready']),
      fields: draft.proposedRows
        .filter((row) => DRAFT_FINANCE_FIELDS.has(row.path.at(-1)) && row.valueType !== 'object')
        .map((row) => ({ label: row.label, value: row.value }))
    }))
  );
}

function recordsFor(workbook, section) {
  switch (section) {
    case 'notes_text':
    case 'notes_entries':
      return noteRecords(workbook, section);
    case 'draft_review':
      return draftReviewRows(workbook);
    case 'checkpoints':
      return asArray(workbook.checkpoints).map((checkpoint) => ({
        ...projectFields(checkpoint, ['checkpoint_id', 'created_at', 'status', 'review_status']),
        counts: projectFields(checkpoint.summary, [
          'total_actions',
          'applied',
          'blocked',
          'warnings'
        ]),
        changes: asArray(checkpoint.changes).map((change) =>
          projectFields(change, [
            'change_id',
            'entity_type',
            'entity_id',
            'operation',
            'human_summary',
            'status'
          ])
        )
      }));
    case 'exchange_rates':
      return asArray(workbook.fxRates).map((rate) =>
        projectFields(rate, ['id', 'fromCurrency', 'toCurrency', 'rate', 'date'])
      );
    case 'bill_payment_links':
      return asArray(workbook.recurringReconciliations).map((link) =>
        projectFields(link, [
          'id',
          'recurringItemId',
          'transactionId',
          'occurrenceDate',
          'decision',
          'method',
          'allocatedBaseAmount',
          'confidence'
        ])
      );
    default:
      return null;
  }
}

export function readWorkbookRecords(environment) {
  const { workbook, arguments: args } = environment;
  const section = asText(args.section);
  if (!WORKBOOK_RECORD_SECTIONS.includes(section)) {
    return failure(
      environment,
      'validation_failed',
      'unknown_section',
      'Choose a listed workbook section.',
      'section'
    );
  }
  const rows = recordsFor(workbook, section);
  if (!rows)
    return failure(
      environment,
      'context_error',
      'notes_unavailable',
      'The saved Notes draft could not be read.'
    );
  const pageSize = clampInteger(args.limit, 1, 50, section === 'notes_text' ? 4 : 25);
  const page = clampInteger(args.page, 1, Math.max(1, Math.ceil(rows.length / pageSize)), 1);
  const end = page * pageSize;
  return envelope(environment.toolName, environment.toolCallId, {
    data: {
      workbookId: workbook.id,
      section,
      page,
      limit: pageSize,
      count: rows.length,
      nextPage: end < rows.length ? page + 1 : null,
      rows: rows.slice(end - pageSize, end),
      ...(section === 'exchange_rates'
        ? {
            baseCurrency: workbook.currency,
            usdToBaseRate: Number(workbook.settings?.usdToBaseRate) || null
          }
        : {})
    }
  });
}
