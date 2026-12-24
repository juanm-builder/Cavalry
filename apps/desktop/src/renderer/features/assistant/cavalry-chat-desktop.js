import { normalizeAppearancePreferences } from '../../app/appearance-preferences.js';
import { NAVIGATION_ROUTES } from '../../app/routes.js';

const fail = (code, message) => ({ ok: false, error: { code, message } });
const invalid = () =>
  fail(
    'invalid_arguments',
    'Choose one supported desktop operation and only its documented fields.'
  );
const success = (result) => ({ ok: true, result });
const pages = new Set([
  ...NAVIGATION_ROUTES.map((route) => route.id),
  'settings-general',
  'settings-files',
  'settings-advisor',
  'settings-account',
  'settings-appearance'
]);
const fileOps = new Set([
  'reveal',
  'save',
  'save-as',
  'open',
  'export-workbook',
  'export-csv',
  'import-csv'
]);
const preferencesOf = ({ appearance, visibility }) => ({
  ...normalizeAppearancePreferences(appearance.preferences),
  amountsHidden: visibility.amountsHidden
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const allowed = (obj, keys) => Object.keys(obj).every((key) => keys.includes(key));

export function desktopContext(desktop) {
  if (!desktop) return fail('desktop_unavailable', 'Open Cavalry for Mac.');
  return success({
    page: desktop.activeRouteId,
    appearance: preferencesOf(desktop),
    pages: [...pages]
  });
}

// These controls are local to this Mac. Do not journal them as financial mutations or
// accept file paths, raw events, arbitrary URLs, or account credentials from a client.
function changeAppearance(workbook, args, { requestId, desktop }) {
  const current = preferencesOf(desktop);
  const { operation, recoveryId, ...patch } = args;
  const recoveryKey = 'cavalry.chat.appearance.' + encodeURIComponent(workbook.id) + '.';
  const storage = desktop.storage ?? window.localStorage;
  const read = (id) => JSON.parse(storage.getItem(recoveryKey + id) || 'null');
  const existing = read(requestId);
  if (existing) {
    if (!same(existing.args, args))
      return fail('request_conflict', 'Use a new request_id for a different change.');
    if (!same(existing.after, current))
      return fail('appearance_changed', 'Check the current appearance before retrying.');
    return success({ status: 'saved', recoveryId: requestId, replayed: true });
  }
  let next;
  if (operation === 'undo-appearance') {
    if (!recoveryId || Object.keys(patch).length) return invalid();
    const target = read(recoveryId);
    if (!target || !same(current, target.after))
      return fail('appearance_conflict', 'A later change conflicts with this undo.');
    next = target.before;
  } else {
    if (recoveryId || !Object.keys(patch).length || !allowed(patch, Object.keys(current)))
      return invalid();
    const candidate = { ...current, ...patch };
    if (patch.customPalette) {
      candidate.customPalette = { ...current.customPalette, ...patch.customPalette };
      if (!patch.theme) candidate.theme = 'custom';
    }
    next = { ...normalizeAppearancePreferences(candidate), amountsHidden: candidate.amountsHidden };
    if (
      typeof next.amountsHidden !== 'boolean' ||
      !Object.entries(candidate).every(([key, value]) =>
        key === 'customPalette'
          ? Object.entries(value).every(
              ([field, color]) => next.customPalette[field] === String(color).toLowerCase()
            )
          : next[key] === value
      )
    )
      return invalid();
  }
  if (same(next, current)) return success({ status: 'unchanged' });
  const record = { before: current, after: next, args };
  storage.setItem(recoveryKey + requestId, JSON.stringify(record));
  if (!same(record, read(requestId)))
    return fail('appearance_recovery', 'Unable to save the current appearance.');
  desktop.appearance.updatePreferences(next);
  if (next.amountsHidden !== current.amountsHidden) desktop.visibility.toggleAmounts();
  return success({ status: 'applied', recoveryId: requestId, appearance: next });
}

export async function runDesktopAction(workbook, args, context) {
  const { desktop } = context;
  if (!desktop) return fail('desktop_unavailable', 'Open Cavalry for Mac.');
  const { operation, page, recordId } = args;
  if (operation === 'navigate') {
    if (!pages.has(page) || !allowed(args, ['operation', 'page', 'recordId'])) return invalid();
    if (recordId) {
      const field = {
        ledger: 'transactions',
        accounts: 'accounts',
        budgets: 'sheets',
        categories: 'categories',
        bills: 'recurringItems'
      }[page];
      if (!field || !workbook[field]?.some((row) => row.id === recordId)) return invalid();
    }
    desktop.show(page, recordId);
    return success({ status: 'opened', page });
  }
  if (operation === 'appearance' || operation === 'undo-appearance') {
    try {
      return changeAppearance(workbook, args, context);
    } catch {
      return fail(
        'appearance_failed',
        'Could not verify local appearance settings. Check Cavalry before retrying.'
      );
    }
  }
  if (!fileOps.has(operation) || !allowed(args, ['operation'])) return invalid();
  // User selection stays on the Mac. Never forward file contents or paths.
  if (['open', 'save-as', 'export-workbook', 'export-csv', 'import-csv'].includes(operation)) {
    void desktop.storageIntent({ operation }).catch(() => {});
    return success({
      status: 'requested',
      operation,
      message: 'Complete the file selection or review on the Mac. Check the result in Cavalry.'
    });
  }
  const result = await desktop.storageIntent({ operation });
  if (!result?.ok || result.canceled)
    return fail('operation_incomplete', 'Check Cavalry. The file operation did not complete.');
  if (operation === 'save') {
    if (
      (result.cached || result.fileUpdated === false || result.fileSyncPending) &&
      !result.durable
    )
      return fail(
        'save_uncertain',
        'Could not verify a durable save. Check Cavalry before retrying.'
      );
    if (result.fileSyncPending)
      return success({
        status: 'saved_locally',
        operation,
        fileSyncPending: true,
        message:
          'Saved to local recovery on this Mac. Cavalry is still waiting for the linked file’s directory sync.'
      });
    if (result.fileUpdated === false || result.cached)
      return success({
        status: 'saved_locally',
        operation,
        fileUpdated: false,
        message:
          'Saved to local recovery on this Mac. The workbook file was not updated. Use Save As to choose a file.'
      });
  }
  return success({ status: 'completed', operation });
}
