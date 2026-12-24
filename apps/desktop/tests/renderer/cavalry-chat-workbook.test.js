import { describe, it, expect, vi } from 'vitest';
import { makeMinimalWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { createTransactionBatchDraftGroup } from '@cavalry/action-review/application/drafts/external-draft-service.js';
import {
  listChatActions,
  prepareChatPlan
} from '../../src/renderer/features/assistant/cavalry-chat-plans.js';
import {
  runDesktopAction,
  desktopContext
} from '../../src/renderer/features/assistant/cavalry-chat-desktop.js';

const context = {
  today: '2026-07-01',
  confirmReview: async () => true,
  services: {
    now: () => '2026-07-01T09:00:00.000Z',
    createId: (prefix) => prefix + '-' + crypto.randomUUID()
  }
};
const run = (book, name, args) =>
  prepareChatPlan(book, { actions: [{ name, arguments: args }] }, context);
const details = (book, ...names) => listChatActions(book, { names }, context).result;
function draftBook() {
  const book = {
    ...makeMinimalWorkbook(),
    externalDraftGroups: [],
    checkpoints: [],
    checkpointIdempotencyRecords: [],
    checkpointAuditEvents: []
  };
  createTransactionBatchDraftGroup({
    workbook: book,
    caller: {
      user_id: 'cavalry_user',
      scopes: ['cavalry.draft.apply'],
      allowed_workbook_ids: [book.id]
    },
    request: {
      date_default: context.today,
      currency_default: 'PHP',
      transactions: [
        {
          description: 'Coffee beans',
          amount: 250,
          direction: 'expense',
          payment_account_hint: 'Cash',
          category_hint: 'Food'
        }
      ]
    },
    ...context.services
  });
  return book;
}
describe('Workbook and draft changes', () => {
  it('renames the file display name and reorders dashboard sections through the controllers', async () => {
    const book = makeMinimalWorkbook();
    const start = details(book, 'customize_dashboard').workbook_settings;
    const layout = start.layout.reverse().map(({ id }, index) => ({ id, visible: index > 0 }));
    const next = await run(book, 'rename_workbook', { name: 'Planning' });
    expect(next).toMatchObject({ ok: true, workbook: { name: 'Planning', id: book.id } });
    const changed = await run(next.workbook, 'customize_dashboard', { layout });
    expect(changed).toMatchObject({
      ok: true,
      workbook: { settings: { dashboardLayout: layout } }
    });
    expect(book.name).toBe('Minimal Workbook');
    expect(
      (await run(book, 'customize_dashboard', { layout: layout.map(() => layout[0]) })).ok
    ).toBe(false);
  });
  it('selects visible editable draft keys only, and rejects without posting', async () => {
    const book = draftBook();
    const [{ id, draftId, fields }] = details(book, 'review_draft').drafts.items;
    const field = fields.find((row) => row.key === 'description').key;
    const edit = { id, draftId, decision: 'edit', field, value: 'Fruit' };
    expect((await run(book, 'review_draft', { ...edit, field: 'source.text' })).ok).toBe(false);
    const changed = await run(book, 'review_draft', edit);
    expect(changed.ok).toBe(true);
    expect(details(changed.workbook, 'review_draft').drafts.items[0].fields).toContainEqual(
      expect.objectContaining({ key: field, value: 'Fruit' })
    );
    const rejected = await run(changed.workbook, 'review_draft', { id, decision: 'reject' });
    expect(rejected).toMatchObject({ ok: true, workbook: { transactions: [] } });
    expect(details(rejected.workbook, 'review_draft').drafts.items).toHaveLength(0);
    expect((await run(rejected.workbook, 'review_draft', { id, decision: 'apply' })).ok).toBe(
      false
    );
  });
  it('requires actual local approval, never a model-supplied confirmation', async () => {
    const book = draftBook();
    const [{ id }] = details(book, 'review_draft').drafts.items;
    const args = { id, decision: 'apply' };
    const confirmReview = vi.fn(async () => false);
    expect(
      (
        await prepareChatPlan(
          book,
          { actions: [{ name: 'review_draft', arguments: args }] },
          { ...context, confirmReview }
        )
      ).ok
    ).toBe(false);
    expect(confirmReview).toHaveBeenCalledWith(expect.stringContaining('Coffee beans'));
    expect((await run(book, 'review_draft', { ...args, confirmedByUser: true })).ok).toBe(false);
    expect(book.transactions).toHaveLength(0);
  });
  it('applies only ready selected proposals and rejects unknown IDs', async () => {
    const book = draftBook();
    const [{ id, draftId }] = details(book, 'review_draft').drafts.items;
    expect(
      (await run(book, 'review_draft', { id, decision: 'apply', selectedDraftIds: ['unknown'] })).ok
    ).toBe(false);
    const applied = await run(book, 'review_draft', {
      id,
      decision: 'apply',
      selectedDraftIds: [draftId]
    });
    expect(applied).toMatchObject({ ok: true, workbook: { transactions: [{ amount: 250 }] } });
    expect(book.transactions).toHaveLength(0);
  });
  it('rejects unknown checkpoint changes and approves only one identified checkpoint', async () => {
    const book = {
      ...makeMinimalWorkbook(),
      checkpoints: [
        {
          workbook_id: 'wb-minimal',
          checkpoint_id: 'a',
          changes: [{ change_id: 'c', status: 'applied' }]
        }
      ]
    };
    expect(details(book, 'review_checkpoint').checkpoints.items[0].changeId).toBe('c');
    expect(
      (
        await run(book, 'review_checkpoint', {
          id: 'a',
          decision: 'rollback',
          changeIds: ['missing']
        })
      ).ok
    ).toBe(false);
    expect(await run(book, 'review_checkpoint', { id: 'a', decision: 'approve' })).toMatchObject({
      ok: true,
      workbook: { checkpoints: [{ review_status: 'approved' }] }
    });
  });
});
function controls() {
  const data = new Map();
  const desktop = {
    activeRouteId: 'dashboard',
    storage: { getItem: (key) => data.get(key), setItem: (key, value) => data.set(key, value) },
    appearance: {
      preferences: {},
      updatePreferences(next) {
        this.preferences = next;
      }
    },
    visibility: {
      amountsHidden: false,
      toggleAmounts() {
        this.amountsHidden = !this.amountsHidden;
      }
    },
    show: vi.fn(),
    storageIntent: vi.fn(async () => ({ ok: true, localPath: 'private' }))
  };
  return {
    desktop,
    invoke: (args, requestId = 'edit') =>
      runDesktopAction(makeMinimalWorkbook(), args, { requestId, desktop })
  };
}
describe('Device controls', () => {
  it('restores custom appearance, respects retries and detects intervening changes', async () => {
    const { desktop, invoke } = controls();
    const initial = desktopContext(desktop).result.appearance;
    const patch = {
      operation: 'appearance',
      customPalette: { text: '#ffcc33' },
      amountsHidden: true
    };
    expect(await invoke(patch)).toMatchObject({
      ok: true,
      result: { appearance: { theme: 'custom', amountsHidden: true } }
    });
    expect((await invoke(patch)).result.replayed).toBe(true);
    expect((await invoke({ ...patch, amountsHidden: false })).ok).toBe(false);
    const undo = { operation: 'undo-appearance', recoveryId: 'edit' };
    desktop.visibility.toggleAmounts();
    expect((await invoke(undo, 'undo')).ok).toBe(false);
    desktop.visibility.toggleAmounts();
    expect((await invoke(undo, 'undo')).ok).toBe(true);
    expect(desktopContext(desktop).result.appearance).toEqual(initial);
  });
  it('refuses malformed colors, arbitrary paths, unknown records and hidden host operations', async () => {
    const { desktop, invoke } = controls();
    for (const args of [
      { operation: 'appearance', customPalette: { bad: 'red' } },
      { operation: 'open', path: '/tmp/private' },
      { operation: 'import-csv', file: 'anything' },
      { operation: 'navigate', page: 'accounts', recordId: 'wrong' },
      { operation: 'execute' },
      { operation: 'navigate', page: 'https://example.invalid' }
    ])
      expect((await invoke(args)).ok).toBe(false);
    expect(desktop.show).not.toHaveBeenCalled();
    expect(desktop.storageIntent).not.toHaveBeenCalled();
  });
  it('opens valid records and distinguishes picking a file from completing a save', async () => {
    const { desktop, invoke } = controls();
    expect((await invoke({ operation: 'navigate', page: 'accounts', recordId: 'cash' })).ok).toBe(
      true
    );
    expect(desktop.show).toHaveBeenCalledWith('accounts', 'cash');
    expect((await invoke({ operation: 'save' })).result).toEqual({
      status: 'completed',
      operation: 'save'
    });
    expect((await invoke({ operation: 'export-csv' })).result.status).toBe('requested');
    expect(desktop.storageIntent).toHaveBeenCalledWith({ operation: 'export-csv' });
  });
});
