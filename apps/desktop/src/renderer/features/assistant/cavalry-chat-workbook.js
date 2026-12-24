import { createSettingsController } from '../settings/settings-controller.js';
import { createDashboardController } from '../dashboard/dashboard-controller.js';
import { normalizeDashboardLayout } from '../dashboard/dashboard-route-model.js';
import { chatLabel } from './cavalry-chat-reads.js';

import { shape, choices, textField, invalid, rejected, page } from './cavalry-chat-plan-support.js';
import {
  buildDraftReviewFeatureModel,
  DRAFT_REVIEW_ACTIONS as REVIEW,
  executeDraftReviewCommand
} from '../drafts/draft-review-controller.js';

const id = textField('Exact ID from the current review list.');
const ids = { type: 'array', items: id, minItems: 1, maxItems: 100, uniqueItems: true };
function proposal(book, type, payload, services) {
  const result = executeDraftReviewCommand(book, { type, payload }, services);
  if (!result.ok) return rejected(result);
  return {
    ok: true,
    workbook: result.workbook,
    summary: { id: payload.id || payload.checkpointId, decision: type }
  };
}

function reviewRows(book) {
  return buildDraftReviewFeatureModel(book, { showAll: true }).queueItems.filter(
    (item) => item.canReject || item.canApply
  );
}

// Applying an external draft or rolling back a checkpoint needs a separate,
// trusted response from the desktop. Model arguments cannot grant it.
async function confirmed(confirmReview, book, operation, lines) {
  if (typeof confirmReview !== 'function' || !lines.length) return false;
  const details = lines.map((line) => line.replace(/[\r\n\u2028\u2029]/g, ' ')).join('\n');
  if (details.length > 2500) return false;
  return (
    (await confirmReview(
      'ChatGPT requested changes in ' +
        chatLabel(book.name) +
        '.\n\n' +
        details +
        '\n\n' +
        operation +
        '?'
    )) === true
  );
}
async function reviewDraft(book, args, { services, confirmReview }) {
  const { id, decision, draftId, field, value, selectedDraftIds } = args;
  const items = reviewRows(book).filter((item) => item.id === id);
  if (items.length !== 1) return invalid('Choose one pending draft or group.');
  const [item] = items;
  const payload = { id, kind: item.kind };
  if (decision === 'edit') {
    const draft = item.drafts.find((row) => row.id === draftId);
    const fields = draft?.proposedRows.filter((row) => row.editable && row.key === field);
    if (selectedDraftIds || fields?.length !== 1 || value === undefined)
      return invalid('Choose an editable field and its draft ID, then provide the new value.');
    const [row] = fields;
    if (
      (row.valueType === 'number' && !/^-?\d+(\.\d+)?$/.test(value)) ||
      (row.valueType === 'boolean' && !['true', 'false'].includes(value))
    )
      return invalid('Supply a valid value of the displayed type.');
    return proposal(book, REVIEW.UPDATE, { ...payload, draftId, path: row.path, value }, services);
  }
  if ([draftId, field, value].some((v) => v !== undefined))
    return invalid('Only supply fields when editing.');
  if (decision === 'reject') {
    if (selectedDraftIds || !item.canReject)
      return invalid('Only a pending draft or entire group can be rejected.');
    return proposal(book, REVIEW.REJECT, payload, services);
  }
  if (
    selectedDraftIds
      ? item.kind !== 'external-group' ||
        selectedDraftIds.some((id) => !item.drafts.some((d) => d.id === id && d.ready))
      : !item.canApply
  )
    return invalid('Review the selected drafts and resolve conflicts first.');
  const selected = item.drafts.filter(
    (row) => !selectedDraftIds || selectedDraftIds.includes(row.id)
  );
  const lines = selected.map(
    (row) =>
      chatLabel(row.title) +
      ' · ' +
      row.proposedRows
        .map((field) => chatLabel(field.label) + ' ' + chatLabel(String(field.value)))
        .join(', ')
  );
  const confirmedByUser = await confirmed(
    confirmReview,
    book,
    'Apply ' + selected.length + ' draft(s)',
    lines
  );
  if (!confirmedByUser)
    return invalid('Drafts were not approved. Review the proposals in Cavalry.');
  return proposal(book, REVIEW.APPLY, { ...payload, selectedDraftIds, confirmedByUser }, services);
}

async function reviewCheckpoint(book, { id, decision, changeIds }, { services, confirmReview }) {
  const checkpoint = book.checkpoints?.find(
    (c) => c.checkpoint_id === id && c.workbook_id === book.id
  );
  if (!checkpoint) return invalid('Unknown checkpoint.');
  if (decision === 'approve') {
    if (changeIds) return invalid('Approval applies to the checkpoint.');
    return proposal(book, REVIEW.APPROVE_CHECKPOINT, { checkpointId: id }, services);
  }
  if (
    !changeIds ||
    changeIds.some(
      (id) =>
        !checkpoint.changes?.some(
          (c) => c.change_id === id && c.status === 'applied' && c.inverse_patch
        )
    )
  )
    return invalid('Choose exact reversible change IDs for rollback.');
  const lines = checkpoint.changes
    .filter((change) => changeIds.includes(change.change_id))
    .map((change) =>
      [change.action_type, change.entity_type, change.entity_id, change.change_id]
        .map(chatLabel)
        .join(' · ')
    );
  const confirmedByUser = await confirmed(
    confirmReview,
    book,
    'Roll back ' + changeIds.length + ' change(s) in checkpoint ' + chatLabel(id),
    lines
  );
  if (!confirmedByUser)
    return invalid('Rollback was not approved. Review the checkpoint in Cavalry.');
  return proposal(
    book,
    REVIEW.ROLLBACK_CHECKPOINT,
    { checkpointId: id, changeIds, confirmedByUser },
    services
  );
}

const sections = normalizeDashboardLayout([]).map(({ id }) => id);

export const workbookActions = {
  review_draft: {
    description:
      'Review a displayed draft or group. For edit send draftId, field key and value as text. Only apply or reject on explicit request. Applying requires confirmation on the Mac. Apply and reject affect the entire group unless applying selectedDraftIds.',
    parameters: shape(
      {
        id,
        decision: choices('edit', 'apply', 'reject'),
        draftId: id,
        field: textField('Editable key.'),
        value: textField('New value.', { minLength: 0, maxLength: 1000 }),
        selectedDraftIds: ids
      },
      ['id', 'decision']
    ),
    run: reviewDraft
  },
  review_checkpoint: {
    description:
      'Only on explicit request, mark a checkpoint reviewed or roll back exact applied changeIds. Rollback requires confirmation on the Mac. For chat recovery use undo_change.',
    parameters: shape({ id, decision: choices('approve', 'rollback'), changeIds: ids }, [
      'id',
      'decision'
    ]),
    run: reviewCheckpoint
  },
  rename_workbook: {
    description: 'Rename the open workbook. Its identity, file and account data stay the same.',
    parameters: shape({ name: { type: 'string', maxLength: 120 } }),
    run(workbook, args) {
      const result = createSettingsController().handleAction(workbook, {
        type: 'rename-workbook',
        payload: args
      });
      if (!result.ok) return invalid(result.errors[0].message);
      return {
        ok: true,
        workbook: result.workbook,
        summary: {
          id: workbook.id,
          name: 'rename_workbook',
          label: chatLabel(result.workbook.name)
        }
      };
    }
  },
  customize_dashboard: {
    description:
      'Set the exact dashboard order and visibility. Include each section once. command shows net worth and cash flow, flows shows charts, money_shape shows assets and obligations.',
    parameters: shape({
      layout: {
        type: 'array',
        minItems: sections.length,
        maxItems: sections.length,
        items: shape({
          id: { type: 'string', enum: sections },
          visible: { type: 'boolean' }
        })
      }
    }),
    run(workbook, args) {
      if (new Set(args.layout.map((row) => row.id)).size !== sections.length)
        return invalid('Include each section exactly once.');
      const result = createDashboardController().handleAction(
        { type: 'apply-dashboard-layout', payload: args },
        { workbook }
      );
      if (!result.ok) return invalid(result.errors[0].message);
      return {
        ok: true,
        workbook: result.workbook,
        summary: {
          id: workbook.id,
          name: 'customize_dashboard',
          layout: result.workbook.settings.dashboardLayout
        }
      };
    }
  }
};
export function workbookDetails(workbook, names, context) {
  if (!names?.some((name) => Object.hasOwn(workbookActions, name))) return {};
  const details = {};
  if (names.includes('review_draft')) {
    const rows = reviewRows(workbook).flatMap((item) =>
      item.drafts.map((draft) => ({ id: item.id, name: item.title, item, draft }))
    );
    details.drafts = page(rows, context, ({ id, item, draft }) => ({
      id,
      kind: item.kind,
      canApplyGroup: item.canApply,
      canReject: item.canReject,
      draftId: draft.id,
      title: chatLabel(draft.title),
      status: draft.status,
      ready: draft.ready,
      issues: draft.issues.map((issue) => chatLabel(issue.message)),
      fields: draft.proposedRows.map(({ key, label, value, valueType, editable }) => ({
        key,
        label: chatLabel(label),
        value: chatLabel(String(value)),
        valueType,
        editable
      }))
    }));
  }
  if (names.includes('review_checkpoint')) {
    const rows = (workbook.checkpoints || [])
      .filter((c) => c.workbook_id === workbook.id)
      .flatMap((c) =>
        (c.changes || []).map((change) => ({
          id: c.checkpoint_id,
          name: change.action_type,
          c,
          change
        }))
      );
    details.checkpoints = page(rows, context, ({ id, c, change }) => ({
      id,
      created: c.created_at,
      review: c.review_status,
      changeId: change.change_id,
      action: change.action_type,
      entityId: change.entity_id,
      status: change.status,
      reversible: change.status === 'applied' && !!change.inverse_patch
    }));
  }
  return {
    ...details,
    workbook_settings: {
      name: chatLabel(workbook.name),
      currency: workbook.currency,
      year: workbook.year,
      timezone: workbook.timezone,
      layout: normalizeDashboardLayout(workbook.settings?.dashboardLayout)
    }
  };
}
