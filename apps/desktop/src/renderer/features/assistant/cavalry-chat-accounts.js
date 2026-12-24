import {
  buildAccountCurrencyRepairPreview,
  findInstitutionById,
  getAccountCurrencyIntegrity,
  getAccountUsage,
  getConfiguredFxRate,
  getStatementCheck,
  isTimeDepositSubtype,
  listInstitutions,
  normalizeDateKey
} from '@cavalry/finance-core';
import { ACCOUNT_ACTIONS, executeAccountCommand } from '../accounts/account-controller.js';
import { createSettingsController, SETTINGS_ACTIONS } from '../settings/settings-controller.js';
import { chatLabel } from './cavalry-chat-reads.js';
import {
  shape,
  textField,
  choices,
  money,
  currency,
  memo,
  named,
  invalid,
  rejected,
  page,
  fail
} from './cavalry-chat-plan-support.js';

const account = textField('Personal account ID or unique exact name.');
const accountId = textField(
  'Exact account ID. Check the current usage before deleting or repairing.'
);
const date = textField('Calendar date YYYY-MM-DD.');
const rate = { type: 'number', minimum: 0, multipleOf: 0.000001 };
const safeFields = ['bankAccountType', 'cardNetwork', 'investmentType', 'loanType', 'assetType'];
const privateFields = [
  'branch',
  'location',
  'accountNumber',
  'mobileNumber',
  'email',
  'accountReference',
  'identifier'
];
const amountFields = [
  'creditLimit',
  'annualFee',
  'costBasis',
  'monthlyContribution',
  'originalBalance',
  'monthlyPayment',
  'acquisitionCost'
];
const fields = (names, schema) => Object.fromEntries(names.map((name) => [name, schema]));
const details = {
  ...fields(safeFields, { type: 'string' }),
  ...fields(
    privateFields,
    textField(
      'Only if explicitly provided. Use a masked identifier. Never send a full card number or credentials.'
    )
  ),
  ...fields(amountFields, money),
  ...fields(['billingDay', 'dueDay', 'paymentDueDay'], {
    type: 'integer',
    minimum: 1,
    maximum: 31
  }),
  ...fields(['maturityDate', 'acquisitionDate'], date),
  interestRate: rate
};
const editable = {
  name: textField('Display name.'),
  subtype: choices('bank', 'cash', 'wallet', 'investment', 'time_deposit', 'credit_card', 'loan'),
  currency,
  institution: textField('Bank or provider. Empty to clear.', { minLength: 0 }),
  institutionId: textField('Optional exact catalog ID. Empty for a custom institution.', {
    minLength: 0
  }),
  logoMode: choices('institution', 'icon'),
  icon: textField('Icon name. Empty clears the icon.', {
    minLength: 0,
    pattern: '^([a-z][a-z0-9_]{0,63})?$'
  }),
  openedDate: date,
  note: memo,
  details: { ...shape(details, []), minProperties: 1 },
  placementDate: date,
  maturityDate: date,
  interestRate: rate,
  estimatedMaturityAmount: money
};
const validDate = (str) => normalizeDateKey(str) === str;
const personal = (row) => ['asset', 'liability'].includes(row?.group);
const byId = (rows, id) =>
  rows.filter((item) => item.id === id).length === 1 ? rows.find((row) => row.id === id) : null;

function makeAccountPayload(args, current, today) {
  const payload = { ...args };
  // The manual editor submits a complete form. A chat correction is a patch.
  const group = current?.group || args.group;
  const subtype = args.subtype || current?.subtype;
  if (args.subtype && (group === 'liability') !== ['loan', 'credit_card'].includes(subtype))
    return null;
  if (args.institutionId && !findInstitutionById(args.institutionId)) return null;
  if (
    [
      args.openedDate,
      args.placementDate,
      args.maturityDate,
      args.details?.maturityDate,
      args.details?.acquisitionDate
    ].some((value) => value !== undefined && !validDate(value))
  )
    return null;
  if (args.details?.accountNumber && /\d(?:[ -]?\d){7,}/.test(args.details.accountNumber))
    return null;
  if (current) {
    payload.accountId = current.id;
    delete payload.account;
    payload.name = args.name ?? current.name;
    payload.note = args.note ?? current.note ?? '';
    if (args.details || args.clearDetails) {
      payload.details = { ...current.details, ...args.details };
      for (const field of args.clearDetails || []) {
        if (Object.hasOwn(args.details || {}, field)) return null;
        delete payload.details[field];
      }
      delete payload.clearDetails;
    }
  } else payload.openedDate = args.openedDate || today;
  const depositKeys = ['placementDate', 'maturityDate', 'interestRate', 'estimatedMaturityAmount'];
  if (isTimeDepositSubtype(subtype)) {
    if (!current) payload.group = 'short_term_asset';
    else for (const key of depositKeys) if (!Object.hasOwn(args, key)) payload[key] = current[key];
    if (
      payload.maturityDate &&
      payload.maturityDate < (payload.placementDate || payload.openedDate || current?.openedDate)
    )
      return null;
  } else if (depositKeys.some((key) => Object.hasOwn(args, key))) return null;
  return payload;
}

function accountCommand(type) {
  return (book, args, { today, services }) => {
    const create = type === ACCOUNT_ACTIONS.CREATE;
    const update = type === ACCOUNT_ACTIONS.UPDATE;
    const current = create
      ? null
      : args.accountId
        ? byId(book.accounts, args.accountId)
        : named(book.accounts, args.account);
    if (
      !create &&
      (!personal(current) || (current.isSystem && type !== ACCOUNT_ACTIONS.CHECK_STATEMENT))
    )
      return invalid(
        'Choose a unique personal account. Protected ledger accounts cannot be changed.'
      );
    let payload = { accountId: current?.id };
    let extra = {};
    if (create || update) {
      if (update && Object.keys(args).length < 2)
        return invalid('Specify an account field to change.');
      payload = makeAccountPayload(args, current, today);
      if (!payload)
        return invalid(
          'Check the subtype, institution, masked details and dates for this account.'
        );
      if (
        book.accounts.some(
          (row) =>
            row.id !== current?.id &&
            row.isActive !== false &&
            row.group === (current?.group || args.group) &&
            row.currency === (args.currency || current?.currency)?.toUpperCase() &&
            row.name.trim().toLowerCase() === payload.name.trim().toLowerCase() &&
            (!current || current.name !== payload.name)
        )
      )
        return invalid('An active account already uses this name, group and currency.');
    } else if (type === ACCOUNT_ACTIONS.CHECK_STATEMENT) {
      const check = getStatementCheck(book, current.id, args.date, args.balance);
      if (!check.ok || !check.matches)
        return fail(
          'statement_mismatch',
          check.ok
            ? `${check.currency} ledger ${check.ledgerBalance}, statement ${check.statementBalance}, difference ${check.difference}. No check was saved.`
            : check.message || 'The statement could not be verified.'
        );
      Object.assign(payload, { date: args.date, balance: args.balance });
      extra = { statement: check };
    } else if (type === ACCOUNT_ACTIONS.REPAIR_CURRENCY) {
      const preview = buildAccountCurrencyRepairPreview(book, {
        accountId: current.id,
        targetCurrency: args.targetCurrency
      });
      if (!preview.ok || !preview.requiresConfirmation || preview.fingerprint !== args.previewId)
        return fail(
          'repair_preview_required',
          'Use list_financial_actions for a current repair preview. Only apply the repair the user requested.'
        );
      // This command validates the same current preview fingerprint again inside finance-core.
      Object.assign(payload, {
        targetCurrency: preview.targetCurrency,
        expectedFingerprint: preview.fingerprint,
        confirmed: true
      });
      extra = {
        target_currency: preview.targetCurrency,
        changed_lines: preview.changedLineCount,
        book_value_delta: preview.bookValueDelta
      };
    } else if (
      type !== ACCOUNT_ACTIONS.DELETE &&
      (current.isActive === false) !== (type === ACCOUNT_ACTIONS.RESTORE)
    ) {
      return invalid('Choose an account in the required active or archived state.');
    }
    const result = executeAccountCommand(book, { type, payload }, services);
    if (!result.ok) return rejected(result);
    const event = result.events[0];
    const id = current?.id || event?.accountId;
    const row = byId(result.workbook.accounts, id);
    if (!row && event?.type !== 'account.deleted')
      return fail('account_not_saved', 'The account change could not be verified.');
    if (create && args.openingBalance > 0) {
      const opening = result.workbook.transactions.at(-1);
      if (
        result.workbook.transactions.length !== book.transactions.length + 1 ||
        opening?.template !== 'opening_balance' ||
        opening.amount !== args.openingBalance ||
        !opening.lines.some((line) => line.accountId === id)
      )
        return fail(
          'opening_balance_missing',
          'Cavalry could not post the opening balance. No changes were made.'
        );
      extra.opening_transaction_id = opening.id;
    }
    return {
      ok: true,
      workbook: result.workbook,
      transactionId: extra.opening_transaction_id,
      summary: {
        id,
        label: chatLabel(row?.name || current?.name),
        operation: event?.type,
        ...(event?.removedTransactionIds?.length
          ? { removed_opening_ids: event.removedTransactionIds }
          : {}),
        warnings: result.warnings.map((w) => w.code),
        ...extra
      }
    };
  };
}

export const accountActions = {
  create_account: {
    description:
      'Create a personal asset or liability, optionally including a dated opening balance. Set a rate first for foreign balances.',
    parameters: shape(
      { ...editable, group: choices('asset', 'liability'), openingBalance: money },
      ['name', 'group', 'subtype', 'currency']
    ),
    run: accountCommand(ACCOUNT_ACTIONS.CREATE)
  },
  update_account: {
    description:
      'Edit or rename a personal account, including its appearance and details. Send only changed fields. History keeps its currency.',
    parameters: shape(
      {
        account,
        ...editable,
        clearDetails: {
          type: 'array',
          items: choices(...Object.keys(details)),
          uniqueItems: true,
          minItems: 1,
          maxItems: Object.keys(details).length
        }
      },
      ['account']
    ),
    run: accountCommand(ACCOUNT_ACTIONS.UPDATE)
  },
  archive_account: {
    description: 'Hide a personal account while preserving all history.',
    parameters: shape({ account }),
    run: accountCommand(ACCOUNT_ACTIONS.ARCHIVE)
  },
  restore_account: {
    description: 'Restore an archived account by ID or unique name.',
    parameters: shape({ account }),
    run: accountCommand(ACCOUNT_ACTIONS.RESTORE)
  },
  retire_account: {
    description: 'Retire a liability in the workbook. This does not close a real account.',
    parameters: shape({ account }),
    run: accountCommand(ACCOUNT_ACTIONS.RETIRE)
  },
  delete_account: {
    description:
      'Delete an explicitly selected unused account and its opening entries. Cavalry archives accounts with other references instead.',
    parameters: shape({ accountId }),
    run: accountCommand(ACCOUNT_ACTIONS.DELETE)
  },
  check_statement: {
    description:
      'Save a dated statement check only when the ledger matches the supplied native closing balance. Use a positive amount for debt owed.',
    parameters: shape({ account, date, balance: { type: 'number', multipleOf: 0.01 } }),
    run: accountCommand(ACCOUNT_ACTIONS.CHECK_STATEMENT)
  },
  repair_account_currency: {
    description:
      'Correct historical posting currency only on explicit request. First use list_financial_actions with query equal to the account ID. Show the preview and ask about an unclear target before applying.',
    parameters: shape({
      accountId,
      targetCurrency: currency,
      previewId: textField('Matching preview_id for this specific account and target currency.')
    }),
    run: accountCommand(ACCOUNT_ACTIONS.REPAIR_CURRENCY)
  },
  set_exchange_rate: {
    description:
      'Set the current value of 1 USD in workbook currency to an explicit user-provided rate. Changes current valuations.',
    parameters: shape({ usdRate: { ...money, minimum: 0.01 } }),
    run(book, args, { services }) {
      if (!book.currency || book.currency === 'USD')
        return invalid('Use a non-USD base currency workbook.');
      const result = createSettingsController(services).handleAction(book, {
        type: SETTINGS_ACTIONS.updateRate,
        payload: args
      });
      if (!result.ok) return rejected(result);
      if (getConfiguredFxRate(result.workbook, 'USD', book.currency) !== args.usdRate)
        return fail(
          'rate_conflict',
          'An existing FX table entry overrides this setting. Check the current conversion rates.'
        );
      return {
        ok: true,
        workbook: result.workbook,
        summary: { currency: book.currency, usd_rate: args.usdRate }
      };
    }
  }
};

function repairOptions(book, account) {
  const { postingCurrencies } = getAccountCurrencyIntegrity(book, account.id);
  return [...new Set([book.currency, ...postingCurrencies])].map((targetCurrency) => {
    const preview = buildAccountCurrencyRepairPreview(book, {
      accountId: account.id,
      targetCurrency
    });
    return {
      target_currency: targetCurrency,
      transaction_count: preview.affectedTransactionCount,
      changed_lines: preview.changedLineCount,
      book_value_delta: preview.bookValueDelta,
      ...(preview.ok && preview.requiresConfirmation ? { preview_id: preview.fingerprint } : {}),
      blockers: preview.blockers.map((b) => b.code)
    };
  });
}

export function accountDetails(book, names, context) {
  const result = {};
  if (names.includes('set_exchange_rate'))
    result.exchange_rate = {
      currency: book.currency,
      usd_rate: getConfiguredFxRate(book, 'USD', book.currency)
    };
  if (!names.some((name) => Object.hasOwn(accountActions, name) && name !== 'set_exchange_rate'))
    return result;
  if (names.includes('create_account') || names.includes('update_account')) {
    result.institutions = listInstitutions().map(({ id, shortName }) => ({
      id,
      label: chatLabel(shortName)
    }));
  }
  result.personal_accounts = page(
    book.accounts.filter(personal),
    {
      ...context,
      include_archived: context.include_archived || names.includes('restore_account')
    },
    (item) => {
      const usage = getAccountUsage(book, item.id);
      return {
        id: item.id,
        name: chatLabel(item.name),
        group: item.group,
        subtype: chatLabel(item.subtype),
        currency: item.currency,
        institution: chatLabel(item.institution),
        institution_id: item.institutionId,
        icon: chatLabel(item.icon),
        logo_mode: item.logoMode,
        opened: item.openedDate,
        archived: item.isActive === false,
        protected: item.isSystem === true,
        transaction_count: usage.transactionCount,
        ...(names.includes('delete_account')
          ? {
              on_delete: item.isSystem
                ? 'protected'
                : usage.hasNonOpeningReferences
                  ? 'archive'
                  : usage.openingOnly
                    ? 'remove_with_openings'
                    : 'remove'
            }
          : {}),
        ...(names.includes('check_statement')
          ? {
              statement_checks: (item.statementChecks || [])
                .filter((check) => !context.month || check.date.startsWith(context.month))
                .map(({ date, currency, balance }) => ({ date, currency, balance }))
            }
          : {}),
        ...(names.includes('repair_account_currency') && context.query === item.id
          ? { currency_repairs: repairOptions(book, item) }
          : {}),
        ...(names.includes('update_account')
          ? {
              details: Object.fromEntries(
                Object.keys(details)
                  .filter(
                    (key) => !privateFields.includes(key) && Object.hasOwn(item.details || {}, key)
                  )
                  .map((key) => [
                    key,
                    typeof item.details[key] === 'string'
                      ? chatLabel(item.details[key])
                      : item.details[key]
                  ])
              ),
              placement_date: item.placementDate,
              maturity_date: item.maturityDate,
              interest_rate: item.interestRate,
              estimated_maturity: item.estimatedMaturityAmount
            }
          : {})
      };
    }
  );
  return result;
}
