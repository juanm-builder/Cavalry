import { describe, expect, it } from 'vitest';

import {
  describeWorkbookConflicts,
  hasUnverifiedTransactionLoss,
  mergeWorkbookSnapshots,
  reconcileWorkbookSnapshots,
  shouldRefreshWorkbookConflictReview
} from '../../src/application/workbook/workbook-sync-merge-service.js';
import {
  deserializeWorkbookFromFile,
  serializeWorkbookForSave
} from '../../src/application/workbook/workbook-persistence-service.js';
import { deleteLedgerTransactionCommand } from '../../src/application/transactions/transaction-command-service.js';
import { cloneFixture, makeMinimalWorkbook } from '../fixtures/core-workbook-fixtures.js';

function transaction(id, overrides = {}) {
  return {
    id,
    date: '2026-08-29',
    description: id,
    lines: [],
    ...overrides
  };
}

function workbook(transactions = []) {
  const value = cloneFixture(makeMinimalWorkbook());
  value.id = 'main-plan';
  value.updatedAt = '2026-08-29T10:00:00.000Z';
  value.transactions = transactions;
  return value;
}

describe('confirmed transaction history during cloud sync', () => {
  const merge = (base, local, remote) =>
    mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local',
      protectTransactions: true
    });

  it('recovers a gap even if the file was resaved later, without echoing it', () => {
    const base = workbook([transaction('phone'), transaction('kept')]);
    const older = workbook([transaction('kept')]);
    older.updatedAt = '2030-12-01T00:00:00Z';
    older.settings.lastSavedAt = older.updatedAt;
    const before = structuredClone(older);
    const server = cloneFixture(base);
    server.transactions[0].description = 'Newer details';
    const result = merge(base, older, server);
    expect(result).toMatchObject({ ok: true, needsLocalSave: true, needsUpload: false });
    expect(result.workbook).toEqual(server);
    expect(older).toEqual(before);
    expect(base.transactions[0].description).toBe('phone');
  });

  it('preserves a separate edit made to a stale file even when row counts and amounts match', () => {
    const base = workbook([transaction('phone', { amount: 20 })]);
    const local = workbook([transaction('mac', { amount: 20 })]);
    const remote = workbook([transaction('phone', { amount: 35 }), transaction('remote')]);
    const result = merge(base, local, remote);
    expect(result).toMatchObject({ ok: true, needsUpload: true, needsLocalSave: true });
    expect(result.workbook.transactions).toEqual([
      remote.transactions[0],
      local.transactions[0],
      remote.transactions[1]
    ]);
    const again = merge(result.workbook, result.workbook, result.workbook);
    expect(again).toMatchObject({ ok: true, needsUpload: false, needsLocalSave: false });
  });

  it('restores linked bill allocations with the missing transaction, never twice', () => {
    const base = workbook([transaction('phone')]);
    base.recurringReconciliations = [{ id: 'link', transactionId: 'phone' }];
    const local = workbook();
    local.recurringReconciliations = [];
    const result = merge(base, local, base);
    expect(result.workbook).toEqual(base);
    expect(result.needsUpload).toBe(false);
    expect(merge(base, result.workbook, base).workbook.recurringReconciliations).toHaveLength(1);
  });

  it('passes an actual delete through portable storage and both directions despite clock skew', () => {
    const base = workbook([transaction('phone'), transaction('kept')]);
    const removed = deleteLedgerTransactionCommand(base, 'phone').workbook;
    removed.updatedAt = '2020-01-01T00:00:00Z';
    const decoded = deserializeWorkbookFromFile(serializeWorkbookForSave(removed).html).workbook;
    expect(decoded.settings.deletedTransactionIds).toEqual(['phone']);
    expect(hasUnverifiedTransactionLoss(base, decoded)).toBe(false);
    expect(merge(base, base, removed)).toMatchObject({
      ok: true,
      needsUpload: false,
      workbook: removed
    });
    expect(merge(base, removed, base)).toMatchObject({
      ok: true,
      needsUpload: true,
      workbook: removed
    });
    expect(base.settings.deletedTransactionIds).toBeUndefined();
  });

  it('preserves independent offline deletion decisions after the first merge', () => {
    const base = workbook([transaction('one'), transaction('two'), transaction('three')]);
    const left = deleteLedgerTransactionCommand(base, 'one').workbook;
    const right = deleteLedgerTransactionCommand(base, 'two').workbook;
    for (const [local, remote] of [
      [left, right],
      [right, left]
    ]) {
      const result = merge(base, local, remote);
      expect(result.workbook.transactions).toEqual([transaction('three')]);
      expect(result.workbook.settings.deletedTransactionIds).toEqual(['one', 'two']);
      expect(hasUnverifiedTransactionLoss(base, result.workbook)).toBe(false);
    }
  });

  it('never guesses a remote deletion and applies only an explicit review choice', () => {
    const base = workbook([transaction('kept'), transaction('missing')]);
    const remote = workbook([transaction('kept')]);
    const review = merge(base, base, remote);
    expect(review).toMatchObject({
      ok: false,
      conflicts: [{ kind: 'unverified_deletion', path: 'transactions["missing"]' }],
      review: {
        entries: [
          { title: 'missing', local: { action: 'unchanged' }, remote: { action: 'deleted' } }
        ]
      }
    });
    const choose = (side) =>
      reconcileWorkbookSnapshots({
        base,
        local: base,
        remote,
        protectTransactions: true,
        choices: [{ path: review.conflicts[0].path, side }]
      });
    expect(choose('local').workbook).toEqual(base);
    const removal = choose('remote');
    expect(removal.workbook.transactions).toEqual(remote.transactions);
    expect(removal.workbook.settings.deletedTransactionIds).toEqual(['missing']);
    expect(merge(base, base, removal.workbook).ok).toBe(true);
  });

  it('describes the saved entry using readable ledger labels without exposing reference IDs', () => {
    const row = transaction('purchase', {
      amount: 57.25,
      originalCurrency: 'USD',
      categoryId: 'cat-17',
      lines: [{ accountId: 'acct-9', direction: 'credit' }]
    });
    const base = workbook([row]);
    base.accounts = [{ id: 'acct-9', name: 'Daily account', group: 'asset' }];
    base.categories = [{ id: 'cat-17', name: 'Lunch' }];
    const result = merge(base, base, { ...base, transactions: [] });
    const entry = result.review.entries[0];
    expect(entry.local.details.map((field) => field.after)).toEqual([
      '2026-08-29',
      'USD 57.25',
      'Daily account',
      'Lunch'
    ]);
    expect(entry.remote.details).toEqual([]);
  });

  it('reviews the last confirmed copy when both files omit a transaction without a deletion', () => {
    const base = workbook([transaction('linked')]);
    base.recurringReconciliations = [{ id: 'bill-paid', transactionId: 'linked' }];
    const incomplete = workbook();
    incomplete.recurringReconciliations = [];
    const review = merge(base, incomplete, incomplete);
    expect(review).toMatchObject({
      ok: false,
      review: {
        entries: [
          {
            kind: 'unverified_deletion',
            local: { label: 'Last synced copy', action: 'unchanged' },
            remote: { action: 'deleted' }
          }
        ]
      }
    });
    for (const local of [base, incomplete]) {
      const choose = (side) =>
        reconcileWorkbookSnapshots({
          base,
          local,
          remote: incomplete,
          protectTransactions: true,
          choices: [{ path: review.conflicts[0].path, side }]
        });
      const kept = choose('local');
      expect(kept).toMatchObject({ ok: true, workbook: base, needsUpload: true });
      expect(kept.workbook.recurringReconciliations).toHaveLength(1);
      expect(choose('remote').workbook).toMatchObject({
        transactions: [],
        recurringReconciliations: [],
        settings: { deletedTransactionIds: ['linked'] }
      });
    }
  });

  it('keeps reviewed edits and their bill links while dropping only the rejected row', () => {
    const base = workbook([transaction('a'), transaction('b')]);
    base.recurringReconciliations = [
      { id: 'a-link', transactionId: 'a' },
      { id: 'b-link', transactionId: 'b' }
    ];
    const local = cloneFixture(base);
    local.transactions[0].description = 'Revised';
    const remote = workbook([transaction('remote')]);
    remote.recurringReconciliations = [base.recurringReconciliations[1]];
    const result = reconcileWorkbookSnapshots({
      base,
      local,
      remote,
      protectTransactions: true,
      choices: [
        { path: 'transactions["a"]', side: 'local' },
        { path: 'transactions["b"]', side: 'remote' }
      ]
    });
    expect(result.workbook.transactions).toEqual([local.transactions[0], remote.transactions[0]]);
    expect(result.workbook.recurringReconciliations).toEqual([local.recurringReconciliations[0]]);
    expect(result.workbook.settings.deletedTransactionIds).toEqual(['b']);
  });

  it('does not interpret malformed or duplicate transaction IDs as proof of a deletion', () => {
    const base = workbook([transaction('valid')]);
    for (const transactions of [
      null,
      {},
      [null],
      [transaction('')],
      [transaction('same'), transaction('same')]
    ]) {
      const broken = { ...base, transactions };
      expect(merge(base, base, broken)).toMatchObject({
        ok: false,
        conflicts: [{ kind: 'invalid_transaction_history' }]
      });
      expect(merge(base, broken, base).ok).toBe(false);
    }
  });

  it('honors a newer intentional deletion even if the older file is also missing that row', () => {
    const base = workbook([transaction('gone')]);
    const remote = deleteLedgerTransactionCommand(base, 'gone').workbook;
    expect(merge(base, workbook(), remote)).toMatchObject({
      ok: true,
      workbook: remote,
      needsUpload: false
    });
  });
});

describe('workbook sync merge service', () => {
  it('adopts a downloaded workbook with an unset layout without echoing it back to iCloud', () => {
    const sample = workbook();
    delete sample.settings.dashboardLayout;
    const roundTrip = (book) =>
      deserializeWorkbookFromFile(serializeWorkbookForSave(book).html).workbook;
    const base = cloneFixture(roundTrip(sample));
    const remote = roundTrip({ ...base, name: 'After a phone edit' });
    const adopted = mergeWorkbookSnapshots({ base, local: cloneFixture(base), remote });
    expect(adopted).toMatchObject({ ok: true, needsLocalSave: true, needsUpload: false });
    const secondRead = mergeWorkbookSnapshots({ base: remote, local: adopted.workbook, remote });
    expect(secondRead).toMatchObject({ ok: true, needsLocalSave: false, needsUpload: false });
  });

  it('keeps a real layout change and distinguishes an explicit null from an omitted value', () => {
    const base = workbook();
    delete base.settings.dashboardLayout;
    const remote = cloneFixture(base);
    remote.settings.dashboardLayout = undefined;
    const local = cloneFixture(base);
    local.settings.dashboardLayout = { panels: ['totals'] };
    expect(mergeWorkbookSnapshots({ base, local, remote })).toMatchObject({
      ok: true,
      needsUpload: true,
      workbook: { settings: { dashboardLayout: local.settings.dashboardLayout } }
    });
    local.settings.dashboardLayout = null;
    expect(mergeWorkbookSnapshots({ base, local, remote })).toMatchObject({
      ok: true,
      needsUpload: true,
      workbook: { settings: { dashboardLayout: null } }
    });
  });

  it('combines independent offline transaction additions', () => {
    const base = workbook([transaction('base')]);
    const local = cloneFixture(base);
    local.updatedAt = '2026-08-29T10:01:00.000Z';
    local.transactions.push(transaction('phone'));
    const remote = cloneFixture(base);
    remote.updatedAt = '2026-08-29T10:02:00.000Z';
    remote.transactions.push(transaction('mac'));

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result).toMatchObject({ ok: true, needsUpload: true });
    expect(result.workbook.transactions.map(({ id }) => id)).toEqual(['base', 'mac', 'phone']);
    expect(result.workbook.updatedAt).toBe('2026-08-29T10:02:00.000Z');
  });

  it('merges independent statement dates on an existing account and keeps its other edits', () => {
    const base = workbook();
    const local = cloneFixture(base);
    const remote = cloneFixture(base);
    const first = { date: '2026-07-31', balance: -100, currency: 'PHP' };
    const next = { date: '2026-08-31', balance: 200, currency: 'PHP' };
    local.accounts[0].statementChecks = [first];
    remote.accounts[0].statementChecks = [next];
    remote.accounts[0].name = 'Renamed cash';
    for (const [left, right] of [
      [local, remote],
      [remote, local]
    ]) {
      const result = mergeWorkbookSnapshots({ base, local: left, remote: right });
      expect(result.ok).toBe(true);
      expect(result.workbook.accounts[0]).toMatchObject({
        name: 'Renamed cash',
        statementChecks: [next, first]
      });
      const repeated = mergeWorkbookSnapshots({ base, local: result.workbook, remote: right });
      expect(repeated.workbook.accounts).toEqual(result.workbook.accounts);
    }
    // Without a common baseline an absent statement may represent a deletion.
    expect(mergeWorkbookSnapshots({ local, remote }).ok).toBe(false);
  });

  it('keeps explicit account review for competing same-date balances, attribute edits and deletion', () => {
    const base = workbook();
    const local = cloneFixture(base);
    const remote = cloneFixture(base);
    const prior = { date: '2026-07-31', balance: 100, currency: 'PHP' };
    base.accounts[0].statementChecks = [prior];
    const left = { ...prior, balance: 200 };
    const right = { ...prior, balance: 250 };
    local.accounts[0].statementChecks = [left];
    remote.accounts[0].statementChecks = [right];
    const path = 'accounts["cash"]';
    const check = () => mergeWorkbookSnapshots({ base, local, remote });
    expect(check()).toMatchObject({
      ok: false,
      conflicts: [{ path, kind: 'same_record_changed' }]
    });
    const chosen = reconcileWorkbookSnapshots({
      base,
      local,
      remote,
      choices: [{ path, side: 'remote' }]
    });
    expect(chosen.workbook.accounts[0]).toEqual(remote.accounts[0]);
    remote.accounts[0].statementChecks = [prior, { ...right, date: '2026-08-31' }];
    local.accounts[0].name = 'Phone rename';
    remote.accounts[0].note = 'Independent account edit';
    expect(check()).toMatchObject({
      ok: false,
      conflicts: [{ path, kind: 'same_record_changed' }]
    });
    local.accounts = local.accounts.filter((account) => account.id !== 'cash');
    expect(check()).toMatchObject({ ok: false, conflicts: [{ path, kind: 'delete_vs_change' }] });
  });

  it('keeps a proven statement deletion and never resolves an edit against deletion silently', () => {
    const base = workbook();
    const first = { date: '2026-07-31', balance: -100, currency: 'PHP' };
    const next = { date: '2026-08-31', balance: 200, currency: 'PHP' };
    base.accounts[0].statementChecks = [first];
    const local = cloneFixture(base);
    const remote = cloneFixture(base);
    delete local.accounts[0].statementChecks;
    remote.accounts[0].statementChecks = [next, first];
    const result = mergeWorkbookSnapshots({ base, local, remote });
    expect(result.workbook.accounts[0].statementChecks).toEqual([next]);
    remote.accounts[0].statementChecks = [next, { ...first, balance: 123 }];
    expect(mergeWorkbookSnapshots({ base, local, remote })).toMatchObject({
      ok: false,
      conflicts: [{ path: 'accounts["cash"]', kind: 'same_record_changed' }]
    });
  });

  it('keeps the latest bookkeeping timestamp while merging independent changes', () => {
    const base = workbook([transaction('base')]);
    base.settings.lastSavedAt = '2026-08-29T10:00:00.000Z';
    const local = cloneFixture(base);
    local.settings.lastSavedAt = '2026-08-29T10:01:00.000Z';
    local.transactions.push(transaction('phone'));
    const remote = cloneFixture(base);
    remote.settings.lastSavedAt = '2026-08-29T10:02:00.000Z';
    remote.transactions.push(transaction('mac'));

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result.ok).toBe(true);
    expect(result.workbook.settings.lastSavedAt).toBe('2026-08-29T10:02:00.000Z');
  });

  it('preserves a one-sided replacement alongside an independent addition', () => {
    const base = workbook([transaction('old')]);
    const local = cloneFixture(base);
    local.transactions.push(transaction('phone'));
    const remote = cloneFixture(base);
    remote.transactions = [transaction('replacement')];

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions.map(({ id }) => id)).toEqual(['phone', 'replacement']);
  });

  it('keeps a one-sided deletion when the other device changes something else', () => {
    const base = workbook([transaction('keep'), transaction('delete')]);
    const local = cloneFixture(base);
    local.transactions = [transaction('keep')];
    const remote = cloneFixture(base);
    remote.name = 'Renamed remotely';

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result.ok).toBe(true);
    expect(result.workbook.name).toBe('Renamed remotely');
    expect(result.workbook.transactions.map(({ id }) => id)).toEqual(['keep']);
  });

  it('refuses to guess when both devices changed the same transaction differently', () => {
    const base = workbook([
      transaction('shared', {
        description: 'Groceries',
        amount: 500,
        originalCurrency: 'PHP'
      })
    ]);
    const local = cloneFixture(base);
    local.transactions[0].amount = 650;
    const remote = cloneFixture(base);
    remote.transactions[0].amount = 700;

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result).toMatchObject({
      ok: false,
      conflicts: [
        {
          path: 'transactions["shared"]',
          kind: 'same_record_changed'
        }
      ],
      review: {
        conflictCount: 1,
        entries: [
          {
            section: 'Transactions',
            title: 'Groceries',
            message: 'Both copies changed this item differently.',
            local: {
              action: 'edited',
              details: [{ label: 'Amount', before: 'PHP 500', after: 'PHP 650' }]
            },
            remote: {
              action: 'edited',
              details: [{ label: 'Amount', before: 'PHP 500', after: 'PHP 700' }]
            }
          }
        ]
      }
    });
  });

  it('keeps manual review as the default while opt-in server ordering selects the local transaction', () => {
    const base = workbook([transaction('shared', { amount: 500 })]);
    const local = cloneFixture(base);
    local.transactions[0].amount = 650;
    local.transactions.push(transaction('phone', { amount: 125 }));
    const remote = cloneFixture(base);
    remote.transactions[0].amount = 700;
    remote.transactions.push(transaction('mac', { amount: 250 }));

    const defaultResult = mergeWorkbookSnapshots({ base, local, remote });
    const explicitManualResult = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'manual'
    });
    const serverOrderedResult = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(defaultResult).toMatchObject({
      ok: false,
      conflicts: [{ path: 'transactions["shared"]', kind: 'same_record_changed' }]
    });
    expect(explicitManualResult).toEqual(defaultResult);
    expect(serverOrderedResult).toMatchObject({ ok: true, needsUpload: true });
    expect(serverOrderedResult.workbook.transactions.find(({ id }) => id === 'shared').amount).toBe(
      650
    );
    expect(serverOrderedResult.workbook.transactions.map(({ id }) => id)).toEqual(
      expect.arrayContaining(['shared', 'phone', 'mac'])
    );
  });

  it('lets an opt-in local deletion win over a competing remote edit', () => {
    const base = workbook([transaction('shared', { amount: 500 })]);
    const local = cloneFixture(base);
    local.transactions = [];
    const remote = cloneFixture(base);
    remote.transactions[0].amount = 700;

    const result = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(result).toMatchObject({ ok: true, needsUpload: true });
    expect(result.workbook.transactions).toEqual([]);
  });

  it('lets an opt-in local edit win over a competing remote deletion', () => {
    const base = workbook([transaction('shared', { amount: 500 })]);
    const local = cloneFixture(base);
    local.transactions[0].amount = 650;
    const remote = cloneFixture(base);
    remote.transactions = [];

    const result = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(result).toMatchObject({ ok: true, needsUpload: true });
    expect(result.workbook.transactions).toEqual([
      expect.objectContaining({ id: 'shared', amount: 650 })
    ]);
  });

  it('selects local primitive and settings conflicts without consulting timestamps', () => {
    const base = workbook([]);
    base.name = 'Base plan';
    base.settings.usdToBaseRate = 57;
    base.settings.lastSavedAt = '2026-08-29T10:00:00.000Z';
    const local = cloneFixture(base);
    local.name = 'Local plan';
    local.updatedAt = '2026-08-29T10:01:00.000Z';
    local.settings.usdToBaseRate = 58;
    local.settings.lastSavedAt = '2026-08-29T10:01:00.000Z';
    const remote = cloneFixture(base);
    remote.name = 'Remote plan';
    remote.updatedAt = '2026-08-29T10:02:00.000Z';
    remote.settings.usdToBaseRate = 59;
    remote.settings.lastSavedAt = '2026-08-29T10:02:00.000Z';

    const result = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(result.ok).toBe(true);
    expect(result.workbook).toMatchObject({
      name: 'Local plan',
      updatedAt: '2026-08-29T10:01:00.000Z',
      settings: {
        usdToBaseRate: 58,
        lastSavedAt: '2026-08-29T10:01:00.000Z'
      }
    });
  });

  it('applies opt-in local ordering without a base while preserving independent entities', () => {
    const local = workbook([
      transaction('shared', { amount: 125 }),
      transaction('local-new', { amount: 20 })
    ]);
    local.name = 'Local plan';
    const remote = workbook([
      transaction('shared', { amount: 150 }),
      transaction('remote-new', { amount: 30 })
    ]);
    remote.name = 'Remote plan';

    const first = mergeWorkbookSnapshots({
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });
    const second = mergeWorkbookSnapshots({
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(first).toEqual(second);
    expect(first).toMatchObject({
      ok: true,
      usedConservativeUnion: true,
      workbook: { name: 'Local plan' }
    });
    expect(first.workbook.transactions.find(({ id }) => id === 'shared').amount).toBe(125);
    expect(first.workbook.transactions.map(({ id }) => id)).toEqual([
      'local-new',
      'remote-new',
      'shared'
    ]);
  });

  it('preserves ambiguous one-sided transactions when no merge base can prove a deletion', () => {
    const localMissing = workbook([]);
    const remotePresent = workbook([transaction('ambiguous-remote', { amount: 40 })]);
    const localPresent = workbook([transaction('ambiguous-local', { amount: 60 })]);
    const remoteMissing = workbook([]);

    const remoteItemResult = mergeWorkbookSnapshots({
      local: localMissing,
      remote: remotePresent,
      conflictPolicy: 'prefer_local'
    });
    const localItemResult = mergeWorkbookSnapshots({
      local: localPresent,
      remote: remoteMissing,
      conflictPolicy: 'prefer_local'
    });

    expect(remoteItemResult).toMatchObject({ ok: true, usedConservativeUnion: true });
    expect(remoteItemResult.workbook.transactions.map(({ id }) => id)).toEqual([
      'ambiguous-remote'
    ]);
    expect(localItemResult).toMatchObject({ ok: true, usedConservativeUnion: true });
    expect(localItemResult.workbook.transactions.map(({ id }) => id)).toEqual(['ambiguous-local']);
  });

  it('does not route opt-in local ordering through the 50-entry review limit', () => {
    const base = workbook(
      Array.from({ length: 75 }, (_, index) => transaction(`shared-${index}`, { amount: index }))
    );
    const local = cloneFixture(base);
    const remote = cloneFixture(base);
    local.transactions.forEach((item, index) => {
      item.amount = 1000 + index;
    });
    remote.transactions.forEach((item, index) => {
      item.amount = 2000 + index;
    });

    const result = mergeWorkbookSnapshots({
      base,
      local,
      remote,
      conflictPolicy: 'prefer_local'
    });

    expect(result.ok).toBe(true);
    expect(result.review).toBeUndefined();
    expect(result.workbook.transactions).toHaveLength(75);
    expect(result.workbook.transactions.every((item, index) => item.amount === 1000 + index)).toBe(
      true
    );
  });

  it('explains delete-versus-edit conflicts without dumping workbook JSON', () => {
    const base = workbook([transaction('shared', { description: 'Phone bill', note: '' })]);
    const local = cloneFixture(base);
    local.transactions = [];
    const remote = cloneFixture(base);
    remote.transactions[0].note = 'Paid early';

    const result = mergeWorkbookSnapshots({ base, local, remote });

    expect(result).toMatchObject({
      ok: false,
      review: {
        entries: [
          {
            title: 'Phone bill',
            message: 'This device deleted it while iCloud changed it.',
            local: { action: 'deleted' },
            remote: {
              action: 'edited',
              details: [{ label: 'Note', before: 'None', after: 'Paid early' }]
            }
          }
        ]
      }
    });
  });

  it('expands a missing merge base into the specific records that differ', () => {
    const local = workbook([
      transaction('shared', { amount: 500 }),
      transaction('phone', { amount: 125 })
    ]);
    local.name = 'Local plan';
    const remote = workbook([
      transaction('shared', { amount: 650 }),
      transaction('mac', { amount: 250 })
    ]);
    remote.name = 'Cloud plan';

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result.ok).toBe(false);
    expect(result.review.conflictCount).toBe(2);
    expect(result.review.entries.map((entry) => entry.title)).toEqual(['Name', 'shared']);
    expect(result.review.entries.find((entry) => entry.title === 'shared')).toMatchObject({
      section: 'Transactions',
      message: 'The two copies contain different versions of this item.'
    });
  });

  it('automatically merges bookkeeping and device UI metadata without asking the user', () => {
    const local = workbook([transaction('shared'), transaction('phone')]);
    local.updatedAt = '2026-08-29T10:01:00.000Z';
    local.settings.activeAdvisorThreadId = 'advisor-phone';
    local.settings.dashboardLayout = ['cash', 'bills'];
    local.settings.hiddenMonthlyMetrics = { savings: true };
    const remote = workbook([transaction('shared'), transaction('mac')]);
    remote.updatedAt = '2026-08-29T10:02:00.000Z';
    remote.settings.activeAdvisorThreadId = 'advisor-mac';
    remote.settings.dashboardLayout = ['net-worth'];
    remote.settings.hiddenMonthlyMetrics = { savings: false };

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions.map(({ id }) => id)).toEqual(['mac', 'phone', 'shared']);
    expect(result.workbook.updatedAt).toBe('2026-08-29T10:02:00.000Z');
    expect(result.workbook.settings).toMatchObject({
      activeAdvisorThreadId: 'advisor-mac',
      dashboardLayout: ['net-worth'],
      hiddenMonthlyMetrics: { savings: false }
    });
  });

  it('shows only the meaningful transaction when metadata also differs', () => {
    const local = workbook([
      transaction('shared', {
        description: 'Groceries',
        amount: 650,
        updatedAt: '2026-08-29T10:01:00.000Z'
      })
    ]);
    local.settings.activeAdvisorThreadId = 'advisor-phone';
    const remote = workbook([
      transaction('shared', {
        description: 'Groceries',
        amount: 700,
        updatedAt: '2026-08-29T10:02:00.000Z'
      })
    ]);
    remote.settings.activeAdvisorThreadId = 'advisor-mac';

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result.ok).toBe(false);
    expect(result.review).toMatchObject({
      conflictCount: 1,
      entries: [{ path: 'transactions["shared"]', title: 'Groceries' }]
    });
    expect(shouldRefreshWorkbookConflictReview(result.review)).toBe(false);
  });

  it('still asks about a financially meaningful exchange-rate setting', () => {
    const local = workbook([]);
    local.settings.usdToBaseRate = 58;
    local.settings.activeAdvisorThreadId = 'advisor-phone';
    const remote = workbook([]);
    remote.settings.usdToBaseRate = 59;
    remote.settings.activeAdvisorThreadId = 'advisor-mac';

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result.ok).toBe(false);
    expect(result.review).toMatchObject({
      conflictCount: 1,
      entries: [
        {
          path: 'settings.usdToBaseRate',
          section: 'Settings',
          title: 'USD exchange rate',
          local: { details: [{ label: 'Value', after: '58' }] },
          remote: { details: [{ label: 'Value', after: '59' }] }
        }
      ]
    });
  });

  it('does not create a transaction decision for bookkeeping-only item changes', () => {
    const local = workbook([transaction('shared', { updatedAt: '2026-08-29T10:01:00.000Z' })]);
    const remote = workbook([transaction('shared', { updatedAt: '2026-08-29T10:02:00.000Z' })]);

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions[0].updatedAt).toBe('2026-08-29T10:02:00.000Z');
  });

  it('marks legacy whole-workbook and internal-setting reviews for regeneration', () => {
    expect(
      shouldRefreshWorkbookConflictReview({
        conflictCount: 2,
        entries: [{ path: '$' }, { path: 'updatedAt' }]
      })
    ).toBe(true);
    expect(
      shouldRefreshWorkbookConflictReview({
        conflictCount: 1,
        entries: [{ path: 'settings.activeAdvisorThreadId' }]
      })
    ).toBe(true);

    const local = workbook([transaction('phone')]);
    const remote = workbook([transaction('mac')]);
    const review = describeWorkbookConflicts({
      local,
      remote,
      conflicts: [{ path: '$', kind: 'stale_resolution' }]
    });
    expect(review).toMatchObject({ conflictCount: 0, entries: [] });
  });

  it('uses a conservative no-loss union for legacy anchors without a base', () => {
    const local = workbook([transaction('shared'), transaction('phone')]);
    const remote = workbook([transaction('shared'), transaction('mac')]);
    local.settings.lastSavedAt = '2026-08-29T10:01:00.000Z';
    remote.settings.lastSavedAt = '2026-08-29T10:02:00.000Z';

    const result = mergeWorkbookSnapshots({ local, remote });

    expect(result).toMatchObject({ ok: true, usedConservativeUnion: true, needsUpload: true });
    expect(result.workbook.transactions.map(({ id }) => id)).toEqual(['mac', 'phone', 'shared']);
    expect(result.workbook.settings.lastSavedAt).toBe('2026-08-29T10:02:00.000Z');
  });

  it('keeps independent edits and applies the selected side only to a clashing transaction', () => {
    const base = workbook([
      transaction('shared', { amount: 100 }),
      transaction('base-only', { amount: 40 })
    ]);
    const local = cloneFixture(base);
    local.transactions.find((item) => item.id === 'shared').amount = 125;
    local.transactions.push(transaction('local-new', { amount: 20 }));
    const remote = cloneFixture(base);
    remote.transactions.find((item) => item.id === 'shared').amount = 150;
    remote.transactions.push(transaction('remote-new', { amount: 30 }));

    const result = reconcileWorkbookSnapshots({
      base,
      local,
      remote,
      choices: [{ path: 'transactions["shared"]', side: 'remote' }]
    });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions.find((item) => item.id === 'shared').amount).toBe(150);
    expect(result.workbook.transactions.map((item) => item.id)).toEqual(
      expect.arrayContaining(['shared', 'base-only', 'local-new', 'remote-new'])
    );
    expect(result.resolvedPaths).toEqual(['transactions["shared"]']);
  });

  it('can choose a deletion over a competing edit', () => {
    const base = workbook([transaction('shared', { amount: 100 })]);
    const local = cloneFixture(base);
    local.transactions = [];
    const remote = cloneFixture(base);
    remote.transactions[0].amount = 150;

    const result = reconcileWorkbookSnapshots({
      base,
      local,
      remote,
      choices: [{ path: 'transactions["shared"]', side: 'local' }]
    });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions).toEqual([]);
  });

  it('unions independent transactions when resolving a legacy conflict without a base', () => {
    const local = workbook([
      transaction('shared', { amount: 125 }),
      transaction('local-new', { amount: 20 })
    ]);
    const remote = workbook([
      transaction('shared', { amount: 150 }),
      transaction('remote-new', { amount: 30 })
    ]);

    const result = reconcileWorkbookSnapshots({
      local,
      remote,
      choices: [{ path: 'transactions["shared"]', side: 'remote' }]
    });

    expect(result.ok).toBe(true);
    expect(result.workbook.transactions.find((item) => item.id === 'shared').amount).toBe(150);
    expect(result.workbook.transactions.map((item) => item.id)).toEqual(
      expect.arrayContaining(['shared', 'local-new', 'remote-new'])
    );
  });

  it('does not treat mismatched workbook identities as a resolvable conflict', () => {
    const local = workbook([transaction('local')]);
    const remote = { ...workbook([transaction('unrelated')]), id: 'unrelated-plan' };
    const result = reconcileWorkbookSnapshots({
      local,
      remote,
      choices: [{ path: 'id', side: 'local' }]
    });

    expect(result).toMatchObject({ ok: false, code: 'workbook_identity_mismatch' });
    expect(result).not.toHaveProperty('workbook');
  });

  it('fails closed before attempting to resolve a malformed workbook or merge base', () => {
    const local = workbook();
    const remote = workbook();
    expect(reconcileWorkbookSnapshots({ local, remote: null })).toMatchObject({
      ok: false,
      code: 'invalid_workbook'
    });
    expect(
      reconcileWorkbookSnapshots({ base: { id: 'unrelated-plan' }, local, remote })
    ).toMatchObject({ ok: false, code: 'merge_base_mismatch' });
  });

  it('rejects partial, invalid, and stale choices without producing a workbook', () => {
    const base = workbook([
      transaction('first', { amount: 100 }),
      transaction('second', { amount: 200 })
    ]);
    const local = cloneFixture(base);
    local.transactions[0].amount = 110;
    local.transactions[1].amount = 210;
    const remote = cloneFixture(base);
    remote.transactions[0].amount = 120;
    remote.transactions[1].amount = 220;

    expect(
      reconcileWorkbookSnapshots({
        base,
        local,
        remote,
        choices: [{ path: 'transactions["first"]', side: 'local' }]
      })
    ).toMatchObject({ ok: false, code: 'incomplete_resolution' });
    expect(
      reconcileWorkbookSnapshots({
        base,
        local,
        remote,
        choices: [
          { path: 'transactions["first"]', side: 'local' },
          { path: 'transactions["second"]', side: 'remote' },
          { path: 'transactions["unknown"]', side: 'remote' }
        ]
      })
    ).toMatchObject({ ok: false, code: 'stale_resolution' });
    expect(
      reconcileWorkbookSnapshots({
        base,
        local,
        remote,
        choices: [{ path: 'transactions["first"]', side: 'neither' }]
      })
    ).toMatchObject({ ok: false, code: 'invalid_resolution' });
  });
});
