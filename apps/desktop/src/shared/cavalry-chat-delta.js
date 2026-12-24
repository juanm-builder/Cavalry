// Browser-safe wire format: a financial baseline followed by one reversible patch per action.
// The host validates the decoded workbooks again before saving or making any live changes.
const SAVE_FIELDS = new Set(['updatedAt', 'savedAt', 'lastSavedAt']);
const UNSAFE_FIELDS = new Set(['__proto__', 'constructor', 'prototype']);

function requireValid(condition, code = 'journal_invalid_delta') {
  if (!condition) throw Object.assign(new Error('Invalid Cavalry change history.'), { code });
}

function validateJson(value, depth = 0) {
  requireValid(depth <= 100);
  if (
    value == null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    Number.isFinite(value)
  )
    return;
  if (Array.isArray(value)) {
    for (const entry of value) validateJson(entry, depth + 1);
    return;
  }
  requireValid(
    typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
  for (const key of Object.keys(value)) {
    requireValid(!UNSAFE_FIELDS.has(key));
    validateJson(value[key], depth + 1);
  }
}

// IPC uses JSON, where undefined optional properties have the same meaning as absent ones.
function equal(left, right) {
  if (left === right) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && left.length !== right.length) return false;
  for (const key of Object.keys(left)) {
    if (!equal(left[key], Object.hasOwn(right, key) ? right[key] : undefined)) return false;
  }
  return Object.keys(right).every((key) => Object.hasOwn(left, key) || right[key] === undefined);
}

export { equal as equalChatValues };

// A saved Advisor citation's "token" is display text. Neither that history nor its
// attachments belong in financial recovery records. Leave credential checks strict.
export function chatRecoveryWorkbook(workbook) {
  return Object.hasOwn(workbook, 'advisorThreads') ? { ...workbook, advisorThreads: [] } : workbook;
}

// Rows with stable IDs can be undone independently, including when new unrelated rows have
// since been added. Treat an unkeyed or reordered collection as a single conflict unit.
function keyedRows(rows) {
  if (!Array.isArray(rows)) return null;
  const map = new Map();
  for (const [index, row] of rows.entries()) {
    if (typeof row?.id !== 'string' || !row.id || map.has(row.id)) return null;
    map.set(row.id, index);
  }
  return map;
}

function difference(before, after) {
  const fields = [];
  // The native IPC bridge may sort JSON object keys. Patch order must survive that round trip.
  for (const field of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
    const a = Object.hasOwn(before, field) ? before[field] : undefined;
    const b = Object.hasOwn(after, field) ? after[field] : undefined;
    if (equal(a, b)) continue;
    const from = keyedRows(a);
    const to = keyedRows(b);
    if (
      from &&
      to &&
      equal(
        [...from.keys()].filter((id) => to.has(id)),
        [...to.keys()].filter((id) => from.has(id))
      )
    ) {
      const rows = [];
      for (const id of new Set([...from.keys(), ...to.keys()])) {
        const i = from.get(id);
        const j = to.get(id);
        if (!equal(a[i], b[j])) rows.push({ id, from: i, to: j, before: a[i], after: b[j] });
      }
      fields.push({ field, rows });
    } else {
      fields.push({
        field,
        ...(a === undefined ? {} : { before: a }),
        ...(b === undefined ? {} : { after: b })
      });
    }
  }
  return fields;
}

// Copy-on-write keeps the intermediate workbook versions cheap for long statement imports.
export function replayChatRevision(workbook, revision, reverse) {
  const next = { ...workbook };
  const expected = reverse ? 'after' : 'before';
  const target = reverse ? 'before' : 'after';
  const order = reverse ? 'from' : 'to';
  const conflicts = [];
  function conflict(field, id) {
    conflicts.push({
      revisionId: revision.revisionId,
      field,
      id,
      reason: 'changed_after_revision'
    });
  }
  for (const patch of revision.fields) {
    const field = patch.field;
    requireValid(typeof field === 'string' && !UNSAFE_FIELDS.has(field));
    if (reverse && SAVE_FIELDS.has(field)) continue;
    if (!patch.rows) {
      if (!equal(Object.hasOwn(workbook, field) ? workbook[field] : undefined, patch[expected]))
        conflict(field);
      else if (Object.hasOwn(patch, target)) next[field] = patch[target];
      else delete next[field];
      continue;
    }
    const rows = workbook[field];
    const positions = keyedRows(rows);
    if (!positions) {
      conflict(field);
      continue;
    }
    const copy = rows.slice();
    const removes = [];
    const inserts = [];
    for (const row of patch.rows) {
      const index = positions.get(row.id);
      // Cavalry hydrates these two omitted defaults on first reload of
      // built-in categories. Keep later, nonempty customizations protected.
      const same =
        equal(rows[index], row[expected]) ||
        (reverse &&
          field === 'categories' &&
          rows[index] &&
          row[expected] &&
          equal(
            { icon: '', description: '', ...rows[index] },
            { icon: '', description: '', ...row[expected] }
          ));
      if (!same) conflict(field, row.id);
      else if (index == null) inserts.push(row);
      else if (!row[target]) removes.push(index);
      else copy[index] = row[target];
    }
    for (const index of removes.sort((a, b) => b - a)) copy.splice(index, 1);
    for (const row of inserts.sort((a, b) => a[order] - b[order]))
      copy.splice(row[order], 0, row[target]);
    next[field] = copy;
  }
  return { workbook: next, conflicts };
}

export function encodeChatChanges(changes) {
  requireValid(
    Array.isArray(changes) && changes.length && changes.length <= 100,
    'journal_change_limit'
  );
  const base = changes[0]?.before;
  requireValid(typeof base?.id === 'string' && base.id);
  const revisions = changes.map(({ before, after, transactionId = '' }, index) => {
    requireValid(before?.id === base.id && after?.id === base.id, 'journal_workbook_mismatch');
    requireValid(!index || equal(before, changes[index - 1].after), 'journal_discontinuous');
    requireValid(typeof transactionId === 'string' && transactionId.length <= 256);
    const fields = difference(before, after);
    requireValid(
      !fields.some((patch) => patch.field === 'advisorThreads'),
      'journal_nonfinancial_change'
    );
    requireValid(
      fields.some((patch) => !SAVE_FIELDS.has(patch.field)),
      'journal_no_change'
    );
    requireValid(fields.every((patch) => !UNSAFE_FIELDS.has(patch.field)));
    return { transactionId, fields };
  });
  const payload = { version: 1, base: chatRecoveryWorkbook(base), revisions };
  validateJson(payload);
  return payload;
}

export function decodeChatChanges(payload) {
  validateJson(payload);
  const { version, base, revisions } = payload || {};
  requireValid(version === 1 && typeof base?.id === 'string' && base.id);
  requireValid(
    Array.isArray(revisions) && revisions.length && revisions.length <= 100,
    'journal_change_limit'
  );
  let before = base;
  return revisions.map((revision) => {
    requireValid(
      typeof revision?.transactionId === 'string' && revision.transactionId.length <= 256
    );
    requireValid(
      Array.isArray(revision.fields) &&
        revision.fields.some((patch) => !SAVE_FIELDS.has(patch.field))
    );
    const { workbook: after, conflicts } = replayChatRevision(before, revision, false);
    requireValid(
      !conflicts.length && after.id === base.id && equal(difference(before, after), revision.fields)
    );
    const change = { before, after, transactionId: revision.transactionId };
    before = after;
    return change;
  });
}
