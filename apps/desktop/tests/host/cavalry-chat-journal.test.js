import { createRequire } from 'node:module';
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkbook } from '@cavalry/finance-core';
import { hydrateAdvisorWorkbook } from '@cavalry/advisor/application/advisor/advisor-workbook-hydration.js';
import {
  serializeWorkbookForSave,
  deserializeWorkbookFromFile
} from '@cavalry/finance-core/application/workbook/workbook-persistence-service.js';
import {
  prepareChatDeletions,
  prepareChatEntries
} from '../../src/renderer/features/assistant/cavalry-chat-entries.js';

import { decodeChatChanges, encodeChatChanges } from '../../src/shared/cavalry-chat-delta.js';

const require = createRequire(import.meta.url);
const { createCavalryChatJournal } = require('../../src/host/cavalry-chat-journal.cjs');

function batch(count = 2) {
  let before = { id: 'test-book', updatedAt: 'initial', name: 'Private book', transactions: [] };
  const changes = [];
  for (let i = 0; i < count; ++i) {
    const transaction = { id: 'item-' + i, amount: i + 1 };
    const after = {
      ...before,
      updatedAt: 'edit-' + i,
      transactions: [...before.transactions, transaction]
    };
    changes.push({ before, after, transactionId: transaction.id });
    before = after;
  }
  return {
    workbookId: before.id,
    requestId: 'request-1',
    requestFingerprint: 'import-coffee',
    operation: 'record_transactions',
    receipt: { count },
    changes
  };
}

function wire(value) {
  return JSON.parse(JSON.stringify(value));
}

describe('Cavalry chat recovery', () => {
  let userDataDir;
  let journal;
  beforeEach(async () => {
    userDataDir = await mkdtemp(path.join(tmpdir(), 'cavalry-chat-test-'));
    journal = createCavalryChatJournal({ userDataDir });
  });
  afterEach(async () => {
    await rm(userDataDir, { recursive: true, force: true });
  });

  it('has a recoverable version for each of 100 changes before the live save', async () => {
    const request = batch(100);
    const { workbookId, changes } = request;
    const payload = wire(encodeChatChanges(changes));
    expect(JSON.stringify(payload).length).toBeLessThan(JSON.stringify(changes).length / 5);
    const decoded = decodeChatChanges(payload);
    expect(decoded).toEqual(changes);
    const prepared = await journal.prepare({ ...request, changes: decoded });
    expect(prepared.status).toBe('prepared');
    expect(prepared.revisionIds).toHaveLength(100);
    for (const index of [0, 46, 99]) {
      const revisionId = prepared.revisionIds[index];
      expect(await journal.getSnapshot({ workbookId, revisionId })).toEqual(changes[index].before);
    }
    await journal.commit({ workbookId, runId: prepared.runId });
    const preview = await journal.previewUndo({
      workbook: changes.at(-1).after,
      runId: prepared.runId
    });
    expect(preview.changes).toHaveLength(100);
    expect(preview.workbook.transactions).toEqual([]);
  });

  it('saves Cash income and undoes it after reopening a workbook with private Advisor citations', async () => {
    const today = '2026-12-24';
    let counter = 0;
    const services = { createId: (prefix) => prefix + '-' + ++counter };
    const book = hydrateAdvisorWorkbook(
      {
        ...createWorkbook({ now: today, currency: 'PHP' }, services),
        advisorThreads: [
          {
            messages: [
              {
                role: 'assistant',
                text: 'Private thread',
                references: [{ token: 'Cash', source_refs: ['account:cash'] }]
              }
            ]
          }
        ]
      },
      { ...services, now: today }
    );
    const reload = (w) =>
      deserializeWorkbookFromFile(serializeWorkbookForSave(w, { rejectInvalid: true }).html, {
        rejectInvalid: true
      }).workbook;
    const workbook = reload(book);
    expect(workbook.advisorThreads[0].messages[0].references[0].token).toBe('Cash');
    const staged = prepareChatEntries(
      workbook,
      {
        entries: [
          {
            template: 'income_received',
            primaryAccount: 'Cash',
            category: 'Income',
            amount: 150000,
            date: today,
            description: 'Winter gift'
          }
        ]
      },
      { today, services }
    );
    expect(staged.ok).toBe(true);
    const payload = wire(encodeChatChanges(staged.changes));
    expect(JSON.stringify(payload)).not.toContain('Private thread');
    const workbookId = book.id;
    const { runId, revisionIds } = await journal.prepare({
      workbookId,
      operation: 'record_transactions',
      requestId: 'winter',
      changes: decodeChatChanges(payload),
      receipt: staged.result
    });
    await journal.commit({ workbookId, runId });
    const snapshot = await journal.getSnapshot({ workbookId, revisionId: revisionIds[0] });
    expect(snapshot.transactions).toHaveLength(0);
    expect(snapshot.advisorThreads).toEqual([]);
    const saved = reload(staged.workbook);
    expect(saved.transactions[0].amount).toBe(150000);
    expect(saved.advisorThreads).toEqual(workbook.advisorThreads);
    const undo = await journal.previewUndo({ workbook: saved, runId });
    expect(undo.ok).toBe(true);
    expect(undo.workbook.transactions).toEqual([]);
    expect(undo.workbook.advisorThreads).toEqual(saved.advisorThreads);
    expect(() =>
      encodeChatChanges([{ before: saved, after: { ...undo.workbook, advisorThreads: [] } }])
    ).toThrow(expect.objectContaining({ code: 'journal_nonfinancial_change' }));
  });

  it('recognizes default category fields after a reload and protects later customizations', async () => {
    const before = { id: 'book', categories: [{ id: 'id', name: 'General' }] };
    const after = { id: 'book', categories: [{ id: 'id', name: 'Household' }] };
    const { runId } = await journal.prepare({
      workbookId: 'book',
      requestId: 'rename',
      operation: 'apply_financial_actions',
      changes: [{ before, after }]
    });
    await journal.commit({ workbookId: 'book', runId });
    const workbook = {
      id: 'book',
      categories: [{ ...after.categories[0], icon: '', description: '' }]
    };
    expect((await journal.previewUndo({ workbook, runId })).workbook).toEqual(before);
    workbook.categories[0].description = 'Do not lose this edit';
    expect((await journal.previewUndo({ workbook, runId })).ok).toBe(false);
  });

  it('survives sorted IPC keys, Cavalry save, reload and correction undo', async () => {
    const today = '2026-12-20';
    let counter = 0;
    const services = { createId: (prefix) => prefix + '-' + ++counter };
    const workbook = createWorkbook({ now: today, currency: 'PHP' }, services);
    const entry = {
      template: 'expense_paid',
      date: today,
      description: 'Lunch',
      amount: 100,
      primaryAccount: 'Cash',
      category: 'General'
    };
    const staged = prepareChatEntries(workbook, { entries: [entry] }, { today, services });
    expect(staged.ok).toBe(true);
    const transactionId = staged.changes[0].transactionId;
    const correction = prepareChatEntries(
      staged.workbook,
      { entries: [{ operation: 'update_transaction', transactionId, amount: 150 }] },
      { today, services }
    );
    expect(correction.ok).toBe(true);
    const encoded = encodeChatChanges([...staged.changes, ...correction.changes]);
    const wireCopy = JSON.parse(
      JSON.stringify(encoded, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((key) => [key, v[key]])
            )
          : v
      )
    );
    const changes = decodeChatChanges(wireCopy);
    const { runId, revisionIds } = await journal.prepare({
      workbookId: workbook.id,
      requestId: 'correct',
      operation: 'record_transactions',
      changes
    });
    const saved = serializeWorkbookForSave(correction.workbook, { rejectInvalid: true }).html;
    await journal.commit({ workbookId: workbook.id, runId });
    const reopened = deserializeWorkbookFromFile(saved, { rejectInvalid: true }).workbook;
    expect(reopened.transactions[0].amount).toBe(150);
    const preview = await journal.previewUndo({ workbook: reopened, revisionId: revisionIds[1] });
    expect(preview.ok).toBe(true);
    expect(preview.workbook.transactions[0].amount).toBe(100);
    expect(serializeWorkbookForSave(preview.workbook, { rejectInvalid: true }).html).toBeTruthy();
    expect(
      (await journal.previewUndo({ workbook: reopened, runId })).workbook.transactions
    ).toEqual([]);
  });

  it('restores a deleted posting or a full deletion after save and restart, and protects reused IDs', async () => {
    const today = '2026-12-18';
    let index = 0;
    const services = { createId: (prefix) => prefix + '-' + ++index };
    const entries = [35, 50, 70].map((amount) => ({
      template: 'expense_paid',
      date: today,
      amount,
      description: 'Cafe',
      note: 'Private memo',
      category: 'General',
      primaryAccount: 'Cash'
    }));
    const { workbook } = prepareChatEntries(
      createWorkbook({ now: today, currency: 'PHP' }, services),
      { entries },
      { today, services }
    );
    const [first, keep, last] = workbook.transactions;
    const prepared = prepareChatDeletions(workbook, { transactionIds: [first.id, last.id] });
    const workbookId = workbook.id;
    const { runId, revisionIds } = await journal.prepare({
      workbookId,
      requestId: 'delete-cafe',
      operation: 'delete_transactions',
      changes: decodeChatChanges(wire(encodeChatChanges(prepared.changes))),
      receipt: prepared.result
    });
    expect(revisionIds).toHaveLength(2);
    for (const [i, revisionId] of revisionIds.entries()) {
      const before = await journal.getSnapshot({ workbookId, revisionId });
      expect(before.transactions).toEqual(wire(prepared.changes[i].before.transactions));
    }
    const saved = serializeWorkbookForSave(prepared.workbook, { rejectInvalid: true }).html;
    const committed = await journal.commit({ workbookId, runId });
    expect(JSON.stringify(committed)).not.toContain('Private memo');
    const reopened = deserializeWorkbookFromFile(saved, { rejectInvalid: true }).workbook;
    expect(reopened.transactions.map((row) => row.id)).toEqual([keep.id]);
    const recovered = createCavalryChatJournal({ userDataDir });
    const one = await recovered.previewUndo({ workbook: reopened, revisionId: revisionIds[1] });
    expect(one.workbook.transactions.at(-1)).toEqual(wire(last));
    expect(one.workbook.transactions).toHaveLength(2);
    const all = await recovered.previewUndo({ workbook: reopened, runId });
    expect(all.workbook.transactions).toEqual([wire(first), reopened.transactions[0], wire(last)]);
    expect(serializeWorkbookForSave(all.workbook, { rejectInvalid: true }).html).toBeTruthy();
    const reusedId = {
      ...reopened,
      transactions: [...reopened.transactions, { ...first, amount: 200 }]
    };
    expect(await recovered.previewUndo({ workbook: reusedId, runId })).toMatchObject({
      ok: false,
      changes: [],
      conflicts: [{ id: first.id }]
    });
  });

  it('only prepares once across races, refuses uncertain replay and remembers the committed receipt after restart', async () => {
    const request = batch();
    const other = createCavalryChatJournal({ userDataDir });
    const pair = await Promise.all([journal.prepare(request), other.prepare(request)]);
    expect(pair.map((item) => item.status).sort()).toEqual(['prepared', 'uncertain']);
    const { runId } = pair[0];
    const { workbookId } = request;
    const recovered = createCavalryChatJournal({ userDataDir });
    expect(await recovered.prepare(request)).toMatchObject({ runId, status: 'uncertain' });
    expect(await recovered.lookup(request)).not.toHaveProperty('receipt');
    await expect(
      recovered.previewUndo({ workbook: request.changes.at(-1).after, runId })
    ).rejects.toMatchObject({ code: 'journal_uncertain' });
    await journal.commit({ workbookId, runId });
    const committed = await recovered.commit({ workbookId, runId });
    expect(committed).toMatchObject({ status: 'committed', receipt: { count: 2 } });
    expect(await recovered.prepare(request)).toEqual(committed);
    await expect(
      recovered.lookup({ ...request, requestFingerprint: 'other' })
    ).rejects.toMatchObject({ code: 'journal_request_conflict' });
    expect(await recovered.lookup({ ...request, workbookId: 'different' })).toBeNull();
  });

  it('undoes one revision or the run in reverse order and preserves unrelated changes and timestamps', async () => {
    const request = batch();
    const { workbookId } = request;
    const { runId, revisionIds } = await journal.prepare(request);
    await journal.commit({ workbookId, runId });
    const saved = request.changes.at(-1).after;
    const extra = { id: 'newer', amount: 5 };
    const current = {
      ...saved,
      updatedAt: 'later',
      name: 'Renamed',
      transactions: [extra, ...saved.transactions]
    };
    const one = await journal.previewUndo({ workbook: current, revisionId: revisionIds[0] });
    expect(one.workbook).toEqual({ ...current, transactions: [extra, saved.transactions[1]] });
    const run = await journal.previewUndo({ workbook: current, runId });
    expect(run.workbook).toEqual({ ...current, transactions: [extra] });
    expect(current.transactions).toHaveLength(3);
    const undo = await journal.prepare({
      workbookId,
      operation: 'undo',
      requestId: 'undo-1',
      changes: run.changes,
      undoOf: run.revisionIds
    });
    await journal.commit({ workbookId, runId: undo.runId });
    expect(
      (await journal.previewUndo({ workbook: run.workbook, runId: undo.runId })).workbook
    ).toEqual(current);
    const edited = {
      ...current,
      transactions: current.transactions.map((item) =>
        item.id === 'item-0' ? { ...item, amount: 9 } : item
      )
    };
    const conflict = await journal.previewUndo({ workbook: edited, runId });
    expect(conflict).toMatchObject({
      ok: false,
      changes: [],
      conflicts: [{ id: 'item-0', revisionId: revisionIds[0] }]
    });
    expect(conflict).not.toHaveProperty('workbook');
  });

  it('restores multiple edits to the same row, removals and optional fields', async () => {
    const request = batch(1);
    const before = request.changes[0].after;
    const after = {
      ...before,
      transactions: [{ id: 'item-0', amount: 20 }],
      settings: { flag: true }
    };
    request.changes.push(
      { before, after },
      { before: after, after: { ...after, transactions: [] } }
    );
    const prepared = await journal.prepare(request);
    const { runId, revisionIds } = prepared;
    await journal.commit({ workbookId: request.workbookId, runId });
    expect(
      await journal.getSnapshot({ workbookId: request.workbookId, revisionId: revisionIds[2] })
    ).toEqual(after);
    const preview = await journal.previewUndo({ workbook: request.changes.at(-1).after, runId });
    expect(preview.workbook).toEqual({ ...request.changes[0].before, updatedAt: 'edit-0' });
  });

  it('keeps credentials and workbook data out of metadata and rejects tampered recovery files', async () => {
    const request = batch(1);
    request.receipt = {
      count: 1,
      headers: { authorization: 'Bearer secret' },
      apiKey: 'hidden',
      workbook: request.changes[0].before
    };
    const { workbookId } = request;
    const { runId } = await journal.prepare(request);
    const result = await journal.commit({ workbookId, runId });
    expect(result.receipt).toEqual({ count: 1 });
    const [history] = await journal.list({ workbookId });
    expect(history).not.toHaveProperty('receipt');
    expect(history).not.toHaveProperty('changes');
    const root = path.join(userDataDir, 'Chat Recovery');
    const [book] = await readdir(root);
    const directory = path.join(root, book);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    const files = await readdir(directory);
    for (const name of files) {
      const file = path.join(directory, name);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      if (name.endsWith('.json'))
        expect(await readFile(file, 'utf8')).not.toMatch(/secret|hidden|Private book|request-1/);
    }
    await writeFile(
      path.join(
        directory,
        files.find((name) => name.endsWith('.gz'))
      ),
      'damaged'
    );
    await expect(
      journal.previewUndo({ workbook: request.changes.at(-1).after, runId })
    ).rejects.toMatchObject({ code: 'journal_corrupt' });
  });

  it('fails closed on invalid changes, sensitive fields and symlinks', async () => {
    const request = batch();
    await expect(journal.prepare(batch(101))).rejects.toMatchObject({
      code: 'journal_change_limit'
    });
    const bad = wire(request);
    bad.changes[1].before.name = 'stale';
    await expect(journal.prepare(bad)).rejects.toMatchObject({ code: 'journal_discontinuous' });
    const sensitive = batch(1);
    sensitive.changes[0].before.settings = { api_key: 'must not be stored' };
    await expect(journal.prepare(sensitive)).rejects.toMatchObject({
      code: 'journal_sensitive_field'
    });
    expect(await journal.lookup(request)).toBeNull();
    const root = path.join(userDataDir, 'Chat Recovery');
    await rm(root, { recursive: true });
    await symlink(userDataDir, root);
    await expect(journal.prepare(request)).rejects.toMatchObject({
      code: 'journal_private_directory_required'
    });
  });

  it('rejects unsafe keys, corrupted deltas and a changed workbook identity on the IPC boundary', () => {
    const payload = wire(encodeChatChanges(batch().changes));
    const poisoned = wire(payload);
    poisoned.base.settings = JSON.parse('{"__proto__":{"bad":true}}');
    expect(() => decodeChatChanges(poisoned)).toThrow();
    const forged = wire(payload);
    forged.revisions[0].fields[0].field = 'constructor';
    expect(() => decodeChatChanges(forged)).toThrow();
    const wrong = wire(payload);
    wrong.revisions[0].fields.find((field) => field.rows).rows[0].id = 'wrong';
    expect(() => decodeChatChanges(wrong)).toThrow();
    payload.revisions[0].fields.push({ field: 'id', before: 'test-book', after: 'wrong' });
    expect(() => decodeChatChanges(payload)).toThrow();
  });
});
