import { normalizeDateKey, validateLedgerInvariants } from '@cavalry/finance-core';
import { equalChatValues } from '../../../shared/cavalry-chat-delta.js';
import { introducesBrokenLinks } from './cavalry-chat-dependencies.js';
import { chatLabel } from './cavalry-chat-reads.js';
import { ledgerActions, ledgerDetails } from './cavalry-chat-ledger.js';
import { budgetActions, budgetDetails } from './cavalry-chat-budgets.js';
import { recurringActions, recurringDetails } from './cavalry-chat-recurring.js';
import { workbookActions, workbookDetails } from './cavalry-chat-workbook.js';
import { csvActions, csvDetails } from './cavalry-chat-csv.js';

// Chat only sees the explicitly registered contracts. A new assistant or host command
// cannot become available to a remote caller through the desktop's internal registry.
const actions = {
  ...ledgerActions,
  ...budgetActions,
  ...recurringActions,
  ...workbookActions,
  ...csvActions
};
const fail = (code, message) => ({ ok: false, error: { code, message } });

function fieldsOnly(value, names) {
  return (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).every((key) => names.includes(key))
  );
}

// Validate the exact schema returned by discovery, including nested action inputs.
// No additional fields, host flags, implicit type conversions or unbounded strings.
function valid(value, schema) {
  if (!schema || (schema.enum && !schema.enum.includes(value))) return false;
  switch (schema.type) {
    case 'object':
      return (
        fieldsOnly(value, Object.keys(schema.properties)) &&
        Object.keys(value).length >= (schema.minProperties ?? 0) &&
        (schema.required || []).every((key) => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, entry]) => valid(entry, schema.properties[key]))
      );
    case 'array':
      return (
        Array.isArray(value) &&
        value.length >= (schema.minItems ?? 0) &&
        value.length <= (schema.maxItems ?? 100) &&
        (!schema.uniqueItems || new Set(value).size === value.length) &&
        value.every((item) => valid(item, schema.items))
      );
    case 'integer':
    case 'number': {
      if (
        !Number.isFinite(value) ||
        value < schema.minimum ||
        value > schema.maximum ||
        value <= schema.exclusiveMinimum ||
        value >= schema.exclusiveMaximum
      )
        return false;
      if (schema.type === 'integer') return Number.isSafeInteger(value);
      const scale = schema.multipleOf ? Math.round(1 / schema.multipleOf) : 100;
      const units = Math.round(value * scale);
      return Number.isSafeInteger(units) && units / scale === value;
    }
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return (
        typeof value === 'string' &&
        !value.includes('\0') &&
        value.trim().length >= (schema.minLength ?? 1) &&
        value.length <= (schema.maxLength ?? 240) &&
        (!schema.pattern || new RegExp(schema.pattern).test(value))
      );
    default:
      return false;
  }
}

export function listChatActions(workbook, args = {}, { today, services, desktop } = {}) {
  if (!workbook?.id) return fail('workbook_unavailable', 'Open a valid workbook in Cavalry.');
  const names = args?.names;
  if (
    !fieldsOnly(args, ['names', 'month', 'offset', 'query', 'include_archived']) ||
    (names !== undefined &&
      (!Array.isArray(names) ||
        !names.length ||
        names.length > 8 ||
        names.some((name) => typeof name !== 'string' || !Object.hasOwn(actions, name)))) ||
    (args.month !== undefined &&
      (typeof args.month !== 'string' || !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(args.month))) ||
    (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 0)) ||
    (args.query !== undefined && (typeof args.query !== 'string' || args.query.length > 256)) ||
    (args.include_archived !== undefined && typeof args.include_archived !== 'boolean')
  ) {
    return fail(
      'invalid_arguments',
      'Omit names to list actions or supply 1–8 action names with optional month, offset, query and include_archived.'
    );
  }
  const requested = names ? [...new Set(names)] : Object.keys(actions);
  const result = {
    actions: requested.map((name) => ({
      name,
      description: actions[name].description,
      ...(names ? { parameters: structuredClone(actions[name].parameters) } : {})
    }))
  };
  if (names) {
    const context = {
      today,
      services,
      desktop,
      month: args.month,
      offset: args.offset ?? 0,
      query: args.query?.trim() ?? '',
      include_archived: args.include_archived ?? false
    };
    for (const details of [
      ledgerDetails,
      budgetDetails,
      recurringDetails,
      workbookDetails,
      csvDetails
    ]) {
      Object.assign(result, details(workbook, requested, context));
    }
  }
  return { ok: true, result };
}

export async function prepareChatPlan(
  workbook,
  args,
  { today, services = {}, confirmReview, desktop, isCurrent = () => true } = {}
) {
  if (!workbook?.id || !today || normalizeDateKey(today) !== today)
    return fail('workbook_unavailable', 'Open a valid workbook in Cavalry.');
  if (
    !fieldsOnly(args, ['actions']) ||
    !Array.isArray(args.actions) ||
    !args.actions.length ||
    args.actions.length > 20
  )
    return fail('invalid_arguments', 'Supply between 1 and 20 actions.');
  if (
    args.actions.length !== 1 &&
    args.actions.some((action) => action?.name === 'apply_csv_import')
  )
    return fail('invalid_batch', 'Apply a CSV preview in a separate request.');
  const context = {
    today,
    confirmReview,
    desktop,
    isCurrent,
    services: {
      createId: services.createId,
      now: services.now,
      today: () => today,
      defaultDate: () => today
    }
  };
  let staged = workbook;
  let csvGuard;
  const changes = [];
  const summaries = [];
  for (const [index, action] of args.actions.entries()) {
    const prefix = 'Action ' + (index + 1) + ' — ';
    if (
      !fieldsOnly(action, ['name', 'arguments']) ||
      typeof action.name !== 'string' ||
      !Object.hasOwn(actions, action.name)
    )
      return fail('unsupported_action', prefix + 'Choose a supported financial action.');
    const { parameters, run } = actions[action.name];
    if (!valid(action.arguments, parameters))
      return fail(
        'invalid_arguments',
        prefix +
          'Check the required fields and limits with list_financial_actions for ' +
          action.name +
          '.'
      );
    const proposal = await run(staged, action.arguments, context);
    if (!proposal?.ok || proposal.workbook?.id !== workbook.id) {
      const failure = fail(
        proposal?.error?.code || 'action_failed',
        prefix +
          (chatLabel(proposal?.error?.message) || 'The requested action could not be staged.')
      );
      const candidates = proposal?.error?.candidateIds;
      if (action.name === 'pay_bill' && Array.isArray(candidates)) {
        const existing = new Set(workbook.transactions.map((row) => row.id));
        const ids = candidates
          .filter((id) => typeof id === 'string' && existing.has(id))
          .slice(0, 100);
        if (ids.length) failure.error.candidateIds = ids;
      }
      return failure;
    }
    const next = proposal.workbook;
    csvGuard = proposal.csvGuard;
    const changed = !equalChatValues(staged, next);
    summaries.push({
      name: action.name,
      ...proposal.summary,
      ...(!changed ? { changed: false } : {})
    });
    if (!changed) continue;
    if (proposal.changes) changes.push(...proposal.changes);
    else changes.push({ before: staged, after: next, transactionId: proposal.transactionId || '' });
    if (changes.length > 100) return fail('invalid_batch', 'Submit at most 100 changes at once.');
    staged = next;
  }
  if (changes.length) {
    const check = validateLedgerInvariants(staged);
    if (!check.ok) {
      const prior = new Set(
        validateLedgerInvariants(workbook).errors.map((error) => JSON.stringify(error))
      );
      const added = check.errors.find((error) => !prior.has(JSON.stringify(error)));
      if (added) return fail(added.code, chatLabel(added.message));
    }
    if (introducesBrokenLinks(workbook, staged))
      return fail(
        'broken_links',
        'The requested changes would break a workbook reference or payment match. Check related records and try again.'
      );
  }
  return {
    ok: true,
    workbook: staged,
    changes,
    result: { actions: summaries },
    ...(csvGuard ? { csvGuard } : {})
  };
}
