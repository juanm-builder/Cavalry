import { describe, expect, it } from 'vitest';

import {
  cloudWorkbookAutoSyncStorageKey,
  cloudWorkbookSyncStorageKey,
  readCloudWorkbookAutoSyncPreference,
  readCloudWorkbookSyncState,
  removeCloudWorkbookSyncState,
  writeCloudWorkbookAutoSyncPreference,
  writeCloudWorkbookSyncState
} from '../../src/renderer/app/cloud-workbook-sync-state.js';

function createStorage() {
  const values = new Map();
  return {
    values,
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
}

describe('cloud workbook sync state', () => {
  it('keeps a recovered branch local after restart or lost preferences until explicitly enabled', () => {
    const workbookId = 'workbook-recovered-local-branch';
    const storage = createStorage();
    expect(readCloudWorkbookAutoSyncPreference(storage, 'owner', workbookId)).toBe(false);
    expect(readCloudWorkbookAutoSyncPreference(null, 'owner', workbookId)).toBe(false);
    expect(
      readCloudWorkbookAutoSyncPreference(
        {
          getItem() {
            throw new Error('Unavailable');
          }
        },
        'owner',
        workbookId
      )
    ).toBe(false);
    const key = cloudWorkbookAutoSyncStorageKey('owner', workbookId);
    for (const invalid of ['broken json', '{"version":1}', '{"version":1,"enabled":"true"}']) {
      storage.setItem(key, invalid);
      expect(readCloudWorkbookAutoSyncPreference(storage, 'owner', workbookId)).toBe(false);
    }
    writeCloudWorkbookAutoSyncPreference(storage, 'owner', workbookId, true);
    expect(readCloudWorkbookAutoSyncPreference(storage, 'owner', workbookId)).toBe(true);
    expect(readCloudWorkbookAutoSyncPreference(storage, 'another-owner', workbookId)).toBe(false);
    expect(readCloudWorkbookAutoSyncPreference(createStorage(), 'owner', workbookId)).toBe(false);
  });

  it('persists an account-scoped per-workbook autosave preference and defaults to on', () => {
    const storage = createStorage();

    expect(readCloudWorkbookAutoSyncPreference(storage, 'user-1', 'workbook-1')).toBe(true);
    writeCloudWorkbookAutoSyncPreference(storage, 'user-1', 'workbook-1', false);

    expect(readCloudWorkbookAutoSyncPreference(storage, 'user-1', 'workbook-1')).toBe(false);
    expect(readCloudWorkbookAutoSyncPreference(storage, 'user-1', 'workbook-2')).toBe(true);
    expect(readCloudWorkbookAutoSyncPreference(storage, 'user-2', 'workbook-1')).toBe(true);
    expect(cloudWorkbookAutoSyncStorageKey('user-1', 'workbook-1')).toContain(
      'cavalry.cloud-workbook-auto-sync.v1:'
    );
  });

  it('does not reuse an unscoped legacy CloudKit revision anchor', () => {
    const storage = createStorage();
    storage.setItem(
      'cavalry.cloud-workbook-sync.v1:user-1:workbook-1',
      JSON.stringify({ version: 1, revision: 19, conflict: false })
    );

    expect(cloudWorkbookSyncStorageKey('user-1', 'workbook-1')).toContain(
      'cavalry.cloud-workbook-sync.v2:'
    );
    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: false,
      revision: null,
      conflict: false
    });
  });

  it('reuses an immutable merge base until the actual stored contents change', () => {
    const storage = createStorage();
    const read = () => readCloudWorkbookSyncState(storage, 'user-1', 'book');
    const baseWorkbook = { id: 'book', transactions: [{ id: '1', amount: 10 }] };
    writeCloudWorkbookSyncState(storage, 'user-1', 'book', { revision: 2, baseWorkbook });
    const saved = read();
    expect(read()).toBe(saved);
    expect(Object.isFrozen(saved.baseWorkbook.transactions[0])).toBe(true);
    expect(() => saved.baseWorkbook.transactions.push({ id: 'new' })).toThrow();
    expect(Object.isFrozen(baseWorkbook)).toBe(false);
    expect(readCloudWorkbookSyncState(storage, 'other-user', 'book').known).toBe(false);

    const key = cloudWorkbookSyncStorageKey('user-1', 'book');
    const restored = JSON.parse(storage.getItem(key));
    restored.baseWorkbook.transactions[0].amount = 20;
    storage.setItem(key, JSON.stringify(restored));
    expect(read().baseWorkbook.transactions[0].amount).toBe(20);
    expect(saved.baseWorkbook.transactions[0].amount).toBe(10);
    storage.removeItem(key);
    expect(read().known).toBe(false);
  });

  it('persists account-scoped acknowledged revisions and conflict latches', () => {
    const storage = createStorage();

    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: false,
      revision: null,
      conflict: false
    });

    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 7,
      conflict: true,
      conflictNoticeId: 'conflict-iphone-1',
      conflictRemoteRevision: 8
    });
    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: true,
      revision: 7,
      conflict: true,
      conflictNoticeId: 'conflict-iphone-1',
      conflictRemoteRevision: 8
    });
    expect(readCloudWorkbookSyncState(storage, 'user-2', 'workbook-1').known).toBe(false);

    removeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1');
    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1').known).toBe(false);
  });

  it('removes the cross-device adoption marker after a conflict is resolved', () => {
    const storage = createStorage();
    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 7,
      conflict: true,
      conflictNoticeId: 'conflict-iphone-1',
      conflictRemoteRevision: 8
    });

    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 9,
      conflict: false
    });

    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: true,
      revision: 9,
      conflict: false
    });
  });

  it('keeps a manual cloud-deletion tombstone until an explicit upload clears it', () => {
    const storage = createStorage();

    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: null,
      conflict: false,
      remoteDeleted: true
    });
    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: true,
      revision: null,
      conflict: false,
      remoteDeleted: true
    });

    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 1,
      conflict: false,
      remoteDeleted: false
    });
    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: true,
      revision: 1,
      conflict: false
    });
  });

  it('fails closed for malformed state without storing workbook contents', () => {
    const storage = createStorage();
    const key = cloudWorkbookSyncStorageKey('user@example.com', 'workbook/1');
    storage.setItem(key, '{"version":1,"revision":"invalid","conflict":true}');

    expect(key).not.toContain('user@example.com');
    expect(readCloudWorkbookSyncState(storage, 'user@example.com', 'workbook/1')).toEqual({
      known: true,
      revision: null,
      conflict: true
    });
    expect(storage.values.get(key)).not.toMatch(/portable|workbook contents/i);
  });

  it('retains the last confirmed merge base when a newer revision is only queued', () => {
    const storage = createStorage();
    const baseWorkbook = { id: 'workbook-1', name: 'Confirmed copy', transactions: [] };
    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 4,
      conflict: false,
      baseRevision: 4,
      baseWorkbook
    });

    writeCloudWorkbookSyncState(storage, 'user-1', 'workbook-1', {
      revision: 5,
      conflict: false
    });

    expect(readCloudWorkbookSyncState(storage, 'user-1', 'workbook-1')).toEqual({
      known: true,
      revision: 5,
      conflict: false,
      baseRevision: 4,
      baseWorkbook
    });
  });

  it('retains a session fallback when durable application storage is blocked', () => {
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('blocked');
      },
      removeItem: () => {}
    };

    writeCloudWorkbookSyncState(storage, 'blocked-user', 'blocked-workbook', {
      revision: 4,
      conflict: false
    });
    expect(readCloudWorkbookSyncState(storage, 'blocked-user', 'blocked-workbook')).toEqual({
      known: true,
      revision: 4,
      conflict: false
    });
    removeCloudWorkbookSyncState(storage, 'blocked-user', 'blocked-workbook');
    expect(readCloudWorkbookSyncState(storage, 'blocked-user', 'blocked-workbook').known).toBe(
      false
    );
  });
});
