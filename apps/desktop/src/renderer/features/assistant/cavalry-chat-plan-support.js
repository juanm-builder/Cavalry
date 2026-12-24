// Helpers shared only by the exposed workbook operations. Never accept internal IDs,
// callbacks or confirmation flags via an arbitrary command payload.
import { resolveEntity } from './cavalry-assistant-argument-resolution.js';
import { chatLabel } from './cavalry-chat-reads.js';

export const shape = (properties, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false
});
export const textField = (description, extra = {}) => ({ type: 'string', description, ...extra });
export const choices = (...values) => ({ type: 'string', enum: values });
export const money = { type: 'number', minimum: 0, multipleOf: 0.01 };
export const memo = textField(
  'Optional memo. Empty string clears. Never include account credentials.',
  { minLength: 0, maxLength: 2000 }
);
export const currency = textField('Three-letter currency code.', { pattern: '^[a-zA-Z]{3}$' });
export const named = (items, ref) => resolveEntity(items, ref, { preferId: true }).value;
export const fail = (code, message) => ({ ok: false, error: { code, message } });
export const invalid = (message) => fail('invalid_arguments', message);
export const rejected = (result) =>
  fail(
    result.errors?.[0]?.code || 'action_failed',
    result.errors?.[0]?.message || 'Cavalry could not apply the requested change.'
  );

export function page(rows, { offset, query, include_archived }, map) {
  const term = query.toLowerCase();
  const filtered = rows.filter(
    (row) =>
      (include_archived || row.isActive !== false) &&
      (!term || row.id === query || chatLabel(row.name).toLowerCase().includes(term))
  );
  const items = filtered.slice(offset, offset + 50).map(map);
  return {
    items,
    matched: filtered.length,
    next_offset: offset + items.length < filtered.length ? offset + items.length : null
  };
}
