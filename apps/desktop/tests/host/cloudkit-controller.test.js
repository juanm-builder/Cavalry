import { createWorkbook } from '@cavalry/finance-core';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { normalizeCloudState } from '../../src/renderer/app/cloud-workbook-model.js';

const require = createRequire(import.meta.url);
const {
  CLOUD_IPC_CHANNELS,
  createCloudController
} = require('../../src/host/cloud-controller.cjs');
const { createCloudWorkbookController } = require('../../src/host/cloud-workbook-controller.cjs');

function workbookFixture() {
  let sequence = 0;
  return createWorkbook(
    { id: 'workbook-cloudkit-1', name: 'Household' },
    {
      now: () => '2026-08-28T08:00:00.000Z',
      createId: (prefix) => `${prefix}_${++sequence}`
    }
  );
}

function conflictNoticeFixture() {
  return {
    id: 'conflict-1',
    sourceDevice: 'Mac',
    detectedAt: '2026-08-30T01:00:00.000Z',
    baseRevision: 5,
    remoteRevision: 6,
    summary: '1 change needs review',
    resolutionAvailable: true,
    report: {
      version: 1,
      workbookId: 'workbook-cloudkit-1',
      workbookName: 'Household',
      conflictCount: 1,
      omittedCount: 0,
      entries: [
        {
          key: 'transactions:tx-1',
          path: 'transactions["tx-1"]',
          kind: 'same_record_changed',
          section: 'Transactions',
          title: 'Groceries',
          message: 'Both copies changed this item differently.',
          local: {
            label: 'This Mac',
            action: 'edited',
            details: [{ label: 'Amount', before: 'PHP 500', after: 'PHP 650' }]
          },
          remote: {
            label: 'iCloud copy',
            action: 'edited',
            details: [{ label: 'Amount', before: 'PHP 500', after: 'PHP 700' }]
          }
        }
      ]
    }
  };
}

describe('native CloudKit workbook boundary', () => {
  it('preserves the native owner through the host and renderer account model', async () => {
    const rawIdentity = '_1234567890abcdef1234567890abcdef';
    const controller = createCloudController({
      assertTrustedSender: vi.fn(),
      cloudKit: {
        request: async ({ operation }) =>
          operation === 'list'
            ? { ok: true, workbooks: [], pendingCount: 0 }
            : {
                ok: true,
                account: { status: 'available', userId: rawIdentity },
                cloudEnvironment: 'Production',
                pendingCount: 0
              }
      }
    });
    await controller.initialize();
    const state = normalizeCloudState(controller.getState());
    expect(state.user.id).toBe(rawIdentity);
    expect(state.cloudEnvironment).toBe('Production');
    controller.dispose();
  });

  it('disconnects and reconnects through trusted native IPC without deleting data', async () => {
    const handlers = new Map();
    let enabled = true;
    const assertTrustedSender = vi.fn();
    const request = vi.fn(async (payload) => {
      if (payload.operation === 'set_connection') enabled = payload.enabled;
      if (payload.operation === 'list') return { ok: true, workbooks: [], pendingCount: 0 };
      return {
        ok: true,
        account: {
          status: enabled ? 'available' : 'disconnected',
          userId: enabled ? 'owner-a' : null
        },
        pendingCount: 0
      };
    });
    const controller = createCloudController({
      assertTrustedSender,
      cloudKit: { request },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }
    });
    controller.registerHandlers();
    await controller.initialize();
    const generation = controller.getState().sessionGeneration;
    const setConnection = handlers.get(CLOUD_IPC_CHANNELS.setConnection);
    const event = { sender: {} };
    await expect(setConnection(event, { enabled: false })).resolves.toMatchObject({
      ok: true,
      state: { status: 'disconnected', user: null, workbooks: [], error: '' }
    });
    expect(assertTrustedSender).toHaveBeenCalledWith(event);
    expect(controller.getState().sessionGeneration).toBeGreaterThan(generation);
    await controller.restoreExistingSession();
    expect(controller.getState().status).toBe('disconnected');
    await expect(setConnection(event, { enabled: true })).resolves.toMatchObject({
      ok: true,
      state: { status: 'signed_in', user: { id: 'owner-a' } }
    });
    expect(
      request.mock.calls.every(([payload]) =>
        ['status', 'list', 'set_connection'].includes(payload.operation)
      )
    ).toBe(true);
    const count = request.mock.calls.length;
    await expect(setConnection(event, { enabled: 'false' })).resolves.toMatchObject({ ok: false });
    expect(request).toHaveBeenCalledTimes(count);
    controller.dispose();
  });

  it('ignores a stale account check that finishes after disconnect', async () => {
    const handlers = new Map();
    let finishStatus;
    const request = vi.fn(({ operation }) =>
      operation === 'status'
        ? new Promise((resolve) => {
            finishStatus = resolve;
          })
        : Promise.resolve({
            ok: true,
            account: { status: 'disconnected', userId: null },
            pendingCount: 0
          })
    );
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: { request },
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }
    });
    controller.registerHandlers();
    const initializing = controller.initialize();
    await handlers.get(CLOUD_IPC_CHANNELS.setConnection)({}, { enabled: false });
    finishStatus({
      ok: true,
      account: { status: 'available', userId: 'old-owner' },
      pendingCount: 0
    });
    await initializing;
    expect(controller.getState()).toMatchObject({
      status: 'disconnected',
      user: null,
      workbooks: []
    });
    controller.dispose();
  });
  it('validates a portable workbook and marks an explicit keep-local resolution', async () => {
    const requests = [];
    const cloudKit = {
      async request(payload) {
        requests.push(payload);
        return {
          ok: true,
          metadata: {
            id: payload.workbookId,
            name: payload.name,
            year: payload.year,
            currency: payload.currency,
            revision: 6,
            updatedAt: payload.updatedAt
          },
          pending: true
        };
      }
    };
    const controller = createCloudWorkbookController({ cloudKit });

    await expect(
      controller.uploadWorkbook({
        workbook: workbookFixture(),
        expectedRevision: 5,
        conflictResolution: 'keep_local'
      })
    ).resolves.toMatchObject({
      ok: true,
      pending: true,
      metadata: { id: 'workbook-cloudkit-1', revision: 6 }
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      operation: 'save',
      workbookId: 'workbook-cloudkit-1',
      expectedRevision: 5,
      conflictResolution: 'keep_local',
      updatedAt: '2026-08-28T08:00:00.000Z'
    });
    expect(requests[0].portableHtml).toContain('ledger-grove-export');
  });

  it('supports explicit iCloud recreation and idempotent removal by workbook ID', async () => {
    const requests = [];
    const cloudKit = {
      async request(payload) {
        requests.push(payload);
        if (payload.operation === 'save') {
          return {
            ok: true,
            metadata: {
              id: payload.workbookId,
              name: payload.name,
              year: payload.year,
              currency: payload.currency,
              revision: 1,
              updatedAt: payload.updatedAt
            },
            pending: true
          };
        }
        return { ok: true, id: payload.workbookId, pending: true };
      }
    };
    const controller = createCloudWorkbookController({ cloudKit });

    await expect(
      controller.uploadWorkbook({
        workbook: workbookFixture(),
        expectedRevision: null,
        conflictResolution: 'keep_local'
      })
    ).resolves.toMatchObject({
      ok: true,
      pending: true,
      metadata: { id: 'workbook-cloudkit-1', revision: 1 }
    });
    await expect(controller.deleteWorkbook({ workbookId: 'workbook-cloudkit-1' })).resolves.toEqual(
      {
        ok: true,
        id: 'workbook-cloudkit-1',
        pending: true
      }
    );

    expect(requests[0]).toMatchObject({
      operation: 'save',
      workbookId: 'workbook-cloudkit-1',
      expectedRevision: null,
      conflictResolution: 'keep_local'
    });
    expect(requests[1]).toEqual({
      operation: 'delete',
      workbookId: 'workbook-cloudkit-1'
    });
  });

  it('preserves a native missing-workbook result after exact-record recovery', async () => {
    const controller = createCloudWorkbookController({
      cloudKit: {
        request: vi.fn(async () => ({
          ok: false,
          code: 'cloud_workbook_not_found',
          error: 'That workbook is no longer in iCloud.'
        }))
      }
    });

    await expect(
      controller.downloadWorkbook({ workbookId: 'workbook-cloudkit-1' })
    ).resolves.toEqual({
      ok: false,
      code: 'cloud_workbook_not_found',
      error: 'That workbook is no longer in iCloud.'
    });
  });

  it('preserves native revision conflicts without retrying or replacing data', async () => {
    const request = vi.fn(async () => ({
      ok: false,
      code: 'workbook_revision_conflict',
      error: 'Changed on another device.',
      conflict: true
    }));
    const controller = createCloudWorkbookController({ cloudKit: { request } });

    await expect(
      controller.uploadWorkbook({ workbook: workbookFixture(), expectedRevision: 5 })
    ).resolves.toEqual({
      ok: false,
      code: 'workbook_revision_conflict',
      error: 'Changed on another device.',
      conflict: true
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('preserves an actionable terminal Production schema rejection', async () => {
    const controller = createCloudWorkbookController({
      cloudKit: {
        request: vi.fn(async () => ({
          ok: false,
          code: 'cloud_database_update_required',
          error: 'iCloud needs a Cavalry database update before it can save this workbook.',
          errorDetails:
            'Technical code: CKError.serverRejectedRequest. Deploy CavalryWorkbook to Production.',
          errorOperation: 'upload',
          errorWorkbookId: 'workbook-cloudkit-1',
          retryable: false
        }))
      }
    });

    await expect(controller.uploadWorkbook({ workbook: workbookFixture() })).resolves.toMatchObject(
      {
        ok: false,
        code: 'cloud_database_update_required',
        error: 'iCloud needs a Cavalry database update before it can save this workbook.',
        errorDetails:
          'Technical code: CKError.serverRejectedRequest. Deploy CavalryWorkbook to Production.',
        errorOperation: 'upload',
        errorWorkbookId: 'workbook-cloudkit-1',
        retryable: false
      }
    );
  });

  it.each([undefined, false, true])(
    'preserves the native retry decision %s without inventing one',
    async (retryable) => {
      const controller = createCloudWorkbookController({
        cloudKit: {
          request: vi.fn(async () => ({
            ok: false,
            code: 'cloudkit_request_failed',
            error: 'Saved locally; upload failed.',
            ...(retryable === undefined ? {} : { retryable })
          }))
        }
      });
      const result = await controller.uploadWorkbook({ workbook: workbookFixture() });
      expect(result).toMatchObject({ ok: false, code: 'cloudkit_request_failed' });
      if (retryable === undefined) expect(result).not.toHaveProperty('retryable');
      else expect(result.retryable).toBe(retryable);
    }
  );

  it('surfaces a same-revision native conflict in library metadata', async () => {
    const controller = createCloudWorkbookController({
      cloudKit: {
        request: vi.fn(async () => ({
          ok: true,
          workbooks: [
            {
              id: 'workbook-cloudkit-1',
              name: 'Household',
              year: 2026,
              currency: 'PHP',
              revision: 6,
              updatedAt: '2026-08-28T08:00:00.000Z',
              conflict: true
            }
          ],
          pendingCount: 0
        }))
      }
    });

    await expect(controller.listWorkbooks()).resolves.toMatchObject({
      ok: true,
      workbooks: [{ id: 'workbook-cloudkit-1', revision: 6, conflict: true }]
    });
  });

  it('keeps queued workbook metadata distinct from a server-confirmed revision', async () => {
    const controller = createCloudWorkbookController({
      cloudKit: {
        request: vi.fn(async () => ({
          ok: true,
          workbooks: [
            {
              id: 'workbook-cloudkit-1',
              name: 'Household',
              year: 2026,
              currency: 'PHP',
              revision: 6,
              updatedAt: '2026-08-28T08:00:00.000Z',
              pending: true,
              inCloud: false
            }
          ],
          pendingCount: 1
        }))
      }
    });

    await expect(controller.listWorkbooks()).resolves.toMatchObject({
      ok: true,
      workbooks: [{ id: 'workbook-cloudkit-1', revision: 6, pending: true, inCloud: false }],
      pendingCount: 1
    });
  });

  it('shares validated conflict copies only when a workbook needs review', async () => {
    const request = vi.fn(async (payload) => ({
      ok: true,
      metadata: {
        id: payload.workbookId,
        name: 'Household',
        year: 2026,
        currency: 'PHP',
        revision: 6,
        updatedAt: '2026-08-30T01:00:00.000Z',
        conflictNotice: payload.conflictNotice
      }
    }));
    const controller = createCloudWorkbookController({ cloudKit: { request } });

    await expect(
      controller.publishConflictNotice({
        workbookId: 'workbook-cloudkit-1',
        conflictNotice: conflictNoticeFixture(),
        sourceWorkbook: workbookFixture()
      })
    ).resolves.toMatchObject({
      ok: true,
      metadata: {
        conflictNotice: {
          sourceDevice: 'Mac',
          report: { entries: [{ title: 'Groceries' }] }
        }
      }
    });

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'publish_conflict',
        workbookId: 'workbook-cloudkit-1',
        conflictNotice: expect.objectContaining({
          resolutionAvailable: true,
          report: expect.any(String)
        }),
        conflictPortableHtml: expect.stringContaining('ledger-grove-export')
      })
    );
    expect(request.mock.calls[0][0]).not.toHaveProperty('conflictBasePortableHtml');
  });

  it('downloads and validates the conflict copies needed for either device to resolve', async () => {
    const persistence =
      await import('@cavalry/finance-core/application/workbook/workbook-persistence-service.js');
    const sourceWorkbook = workbookFixture();
    sourceWorkbook.name = 'Source copy';
    const baseWorkbook = workbookFixture();
    baseWorkbook.name = 'Common base';
    const request = vi.fn(async () => ({
      ok: true,
      conflictPackage: {
        noticeId: 'conflict-1',
        sourcePortableHtml: persistence.serializeWorkbookForSave(sourceWorkbook, {
          rejectInvalid: true
        }).html,
        basePortableHtml: persistence.serializeWorkbookForSave(baseWorkbook, {
          rejectInvalid: true
        }).html
      }
    }));
    const controller = createCloudWorkbookController({ cloudKit: { request } });

    await expect(
      controller.downloadConflictPackage({
        workbookId: 'workbook-cloudkit-1',
        conflictNoticeId: 'conflict-1'
      })
    ).resolves.toMatchObject({
      ok: true,
      conflictNoticeId: 'conflict-1',
      sourceWorkbook: { id: 'workbook-cloudkit-1', name: 'Source copy' },
      baseWorkbook: { id: 'workbook-cloudkit-1', name: 'Common base' }
    });
    expect(request).toHaveBeenCalledWith({
      operation: 'download_conflict',
      workbookId: 'workbook-cloudkit-1',
      conflictNoticeId: 'conflict-1'
    });
  });
});

describe('iCloud background refresh', () => {
  function deferred() {
    let resolve;
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  function pollingFixture(source = 'browser') {
    const handlers = new Map();
    const sent = [];
    let owner = 'owner-a';
    let paused = false;
    let signedOut = false;
    let nextHold = null;
    let library = [{ id: 'book-a', name: 'Personal', revision: 1, currency: 'PHP' }];
    const status = () => ({
      ok: true,
      account: { status: signedOut ? 'no_account' : 'available', userId: signedOut ? null : owner },
      cloudEnvironment: 'Production'
    });
    const cloudKit = {
      details: vi.fn(() => ({
        accountSource: source,
        syncPaused: paused,
        accountSignedOut: signedOut
      })),
      request: vi.fn(async (payload) => {
        if (nextHold?.operation === payload.operation) {
          const hold = nextHold;
          nextHold = null;
          hold.started.resolve();
          return hold.response.promise;
        }
        if (payload.operation === 'set_connection') {
          paused = !payload.enabled;
          return status();
        }
        if (payload.operation === 'status') return status();
        if (payload.operation === 'list')
          return { ok: true, workbooks: library.map((entry) => ({ ...entry })) };
        throw new Error(`Unexpected operation ${payload.operation}`);
      }),
      selectAccount: vi.fn(async () => {
        owner = 'owner-b';
        library = [{ id: 'book-b', name: 'Other account', revision: 5, currency: 'PHP' }];
        return status();
      }),
      signOut: vi.fn(async () => {
        signedOut = true;
        return status();
      })
    };
    const controller = createCloudController({
      assertTrustedSender() {},
      cloudKit,
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
      BrowserWindow: {
        getAllWindows: () => [{ webContents: { send: (_channel, state) => sent.push(state) } }]
      }
    });
    controller.registerHandlers();
    return {
      controller,
      cloudKit,
      sent,
      setLibrary: (value) => {
        library = value;
      },
      invoke: (channel, payload = {}) => handlers.get(channel)({ sender: {} }, payload),
      hold(operation) {
        const held = { operation, started: deferred(), response: deferred() };
        nextHold = held;
        return held;
      }
    };
  }

  it.each(['browser', 'system'])(
    'refreshes incoming %s revisions within ten seconds without inferring deletion',
    async (source) => {
      vi.useFakeTimers();
      const h = pollingFixture(source);
      try {
        await h.controller.initialize();
        h.sent.length = 0;
        h.setLibrary([{ id: 'book-a', name: 'Personal', revision: 2, currency: 'PHP' }]);
        await vi.advanceTimersByTimeAsync(10000);
        expect(
          h.sent.some(
            (state) =>
              state.workbookChange?.eventType === 'UPDATE' && state.workbookChange.revision === 2
          )
        ).toBe(true);
        h.sent.length = 0;
        h.setLibrary([]);
        await vi.advanceTimersByTimeAsync(10000);
        expect(h.controller.getState().workbooks).toEqual([]);
        expect(h.sent.some((state) => state.workbookChange?.eventType === 'DELETE')).toBe(false);
        expect(
          h.cloudKit.request.mock.calls.some(([payload]) => payload.operation === 'delete')
        ).toBe(false);
      } finally {
        h.controller.dispose();
        vi.useRealTimers();
      }
    }
  );

  it.each(['system', 'browser'])(
    'advances a %s check on return without creating a second polling loop',
    async (source) => {
      vi.useFakeTimers();
      const h = pollingFixture(source);
      const wake = () =>
        h.invoke(CLOUD_IPC_CHANNELS.getState, { foreground: true, expectedUserId: 'owner-a' });
      try {
        await h.controller.initialize();
        const first = h.controller.getState().lastLibraryCheckAt;
        expect(first).toBe(new Date().toISOString());
        h.cloudKit.request.mockClear();
        await vi.advanceTimersByTimeAsync(3000);
        await wake();
        await vi.advanceTimersByTimeAsync(3000);
        expect(h.cloudKit.request).not.toHaveBeenCalled();
        h.setLibrary([{ id: 'book-a', name: 'Phone edit', revision: 2, currency: 'PHP' }]);
        await h.invoke(CLOUD_IPC_CHANNELS.getState, {
          foreground: true,
          expectedUserId: 'owner-b'
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(h.cloudKit.request).not.toHaveBeenCalled();
        const held = h.hold('list');
        await Promise.all([wake(), wake(), wake()]);
        vi.advanceTimersByTime(0);
        await held.started.promise;
        await wake();
        await vi.advanceTimersByTimeAsync(60000);
        expect(h.cloudKit.request).toHaveBeenCalledTimes(2);
        expect(h.controller.getState().lastLibraryCheckAt).toBe(first);
        held.response.resolve({
          ok: true,
          workbooks: [{ id: 'book-a', name: 'Phone edit', revision: 2, currency: 'PHP' }]
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(h.sent.at(-1)).toMatchObject({
          lastLibraryCheckAt: new Date().toISOString(),
          workbookChange: { eventType: 'UPDATE', revision: 2 }
        });
        await vi.advanceTimersByTimeAsync(10000);
        expect(h.cloudKit.request).toHaveBeenCalledTimes(4);
      } finally {
        h.controller.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('never treats a cache event as a completed check or resumes a paused account on focus', async () => {
    vi.useFakeTimers();
    const h = pollingFixture('system');
    try {
      await h.controller.initialize();
      const checked = h.controller.getState().lastLibraryCheckAt;
      await vi.advanceTimersByTimeAsync(6000);
      h.controller.handleNativeEvent('cloudkit', { reason: 'fetched' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.cloudKit.request).toHaveBeenLastCalledWith({ operation: 'list', refresh: false });
      expect(h.controller.getState().lastLibraryCheckAt).toBe(checked);
      await h.invoke(CLOUD_IPC_CHANNELS.setConnection, { enabled: false });
      h.cloudKit.request.mockClear();
      await h.invoke(CLOUD_IPC_CHANNELS.getState, { foreground: true });
      await vi.advanceTimersByTimeAsync(60000);
      expect(h.cloudKit.request).not.toHaveBeenCalled();
      expect(h.controller.getState().syncPaused).toBe(true);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['temporarily_unavailable', 'could_not_determine'])(
    'recovers system iCloud after starting with %s and receives a full library without a push',
    async (status) => {
      vi.useFakeTimers();
      const h = pollingFixture('system');
      try {
        h.cloudKit.request.mockResolvedValueOnce({ ok: true, account: { status } });
        await h.controller.initialize();
        expect(h.controller.getState()).toMatchObject({ status: 'unavailable', user: null });
        await vi.advanceTimersByTimeAsync(10000);
        expect(h.controller.getState()).toMatchObject({
          status: 'signed_in',
          user: { id: 'owner-a' },
          workbooks: [{ id: 'book-a' }]
        });
        expect(h.sent.at(-1).workbooks).toHaveLength(1);
      } finally {
        h.controller.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('publishes account loss on Mac and does not keep checking a signed-out account', async () => {
    vi.useFakeTimers();
    const h = pollingFixture('system');
    try {
      await h.controller.initialize();
      h.cloudKit.request.mockResolvedValueOnce({ ok: true, account: { status: 'no_account' } });
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.sent.at(-1)).toMatchObject({ status: 'signed_out', user: null, workbooks: [] });
      const count = h.cloudKit.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(90000);
      expect(h.cloudKit.request).toHaveBeenCalledTimes(count);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('keeps a cached library usable and respects a longer iCloud retry delay', async () => {
    vi.useFakeTimers();
    const h = pollingFixture('system');
    try {
      await h.controller.initialize();
      const initialCheck = h.controller.getState().lastLibraryCheckAt;
      h.cloudKit.request
        .mockResolvedValueOnce({
          ok: true,
          account: { status: 'available', userId: 'owner-a' },
          cloudEnvironment: 'Production'
        })
        .mockResolvedValueOnce({
          ok: true,
          workbooks: [{ id: 'book-a', name: 'Personal', revision: 1, currency: 'PHP' }],
          code: 'cloud_busy',
          error: 'Please wait',
          retryable: true,
          retryAfterSeconds: 90
        });
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.controller.getState()).toMatchObject({
        errorCode: 'cloud_busy',
        workbooks: [{ id: 'book-a' }]
      });
      const count = h.cloudKit.request.mock.calls.length;
      expect(h.controller.getState().lastLibraryCheckAt).toBe(initialCheck);
      await h.invoke(CLOUD_IPC_CHANNELS.getState, { foreground: true });
      await vi.advanceTimersByTimeAsync(89999);
      expect(h.cloudKit.request).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(h.controller.getState()).toMatchObject({ error: '', workbooks: [{ id: 'book-a' }] });
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('waits for a slow refresh before scheduling another check', async () => {
    vi.useFakeTimers();
    const h = pollingFixture();
    try {
      await h.controller.initialize();
      const held = h.hold('list');
      vi.advanceTimersByTime(10000);
      await held.started.promise;
      const calls = h.cloudKit.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60000);
      expect(h.cloudKit.request.mock.calls).toHaveLength(calls);
      held.response.resolve({
        ok: true,
        workbooks: [{ id: 'book-a', name: 'Personal', revision: 2, currency: 'PHP' }]
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.controller.getState().workbooks[0].revision).toBe(2);
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.cloudKit.request.mock.calls.length).toBeGreaterThan(calls);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['pause', 'sign-out', 'switch'])(
    'discards a pending old library response after %s',
    async (action) => {
      vi.useFakeTimers();
      const h = pollingFixture();
      try {
        await h.controller.initialize();
        const held = h.hold('list');
        const polling = vi.advanceTimersByTimeAsync(10000);
        await held.started.promise;
        if (action === 'pause')
          await h.invoke(CLOUD_IPC_CHANNELS.setConnection, { enabled: false });
        if (action === 'sign-out') await h.invoke(CLOUD_IPC_CHANNELS.signOut);
        if (action === 'switch')
          await h.invoke(CLOUD_IPC_CHANNELS.selectAccount, { source: 'browser' });
        h.sent.length = 0;
        held.response.resolve({
          ok: true,
          workbooks: [{ id: 'book-a', name: 'Stale response', revision: 99 }]
        });
        await polling;
        expect(h.sent).toEqual([]);
        const state = h.controller.getState();
        if (action === 'pause')
          expect(state).toMatchObject({
            syncPaused: true,
            user: { id: 'owner-a' },
            workbooks: [{ id: 'book-a', revision: 1 }]
          });
        if (action === 'sign-out') expect(state).toMatchObject({ user: null, workbooks: [] });
        if (action === 'switch')
          expect(state).toMatchObject({
            user: { id: 'owner-b' },
            workbooks: [{ id: 'book-b', revision: 5 }]
          });
      } finally {
        h.controller.dispose();
        vi.useRealTimers();
      }
    }
  );

  it('does not fetch or compare the old owner after an account switch during the status check', async () => {
    vi.useFakeTimers();
    const h = pollingFixture();
    try {
      await h.controller.initialize();
      const held = h.hold('status');
      const polling = vi.advanceTimersByTimeAsync(10000);
      await held.started.promise;
      await h.invoke(CLOUD_IPC_CHANNELS.selectAccount, { source: 'browser' });
      const calls = h.cloudKit.request.mock.calls.length;
      h.sent.length = 0;
      held.response.resolve({
        ok: true,
        account: { status: 'available', userId: 'owner-a' },
        cloudEnvironment: 'Production'
      });
      await polling;
      expect(h.cloudKit.request.mock.calls).toHaveLength(calls);
      expect(h.sent).toEqual([]);
      expect(h.controller.getState()).toMatchObject({
        user: { id: 'owner-b' },
        workbooks: [{ id: 'book-b' }]
      });
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('publishes authentication expiration immediately and continues polling after unexpected failures', async () => {
    vi.useFakeTimers();
    const h = pollingFixture();
    try {
      await h.controller.initialize();
      h.cloudKit.request.mockResolvedValueOnce({
        ok: true,
        account: { status: 'no_account', userId: null },
        cloudEnvironment: 'Production'
      });
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.sent.at(-1).user).toBeNull();
      h.cloudKit.details.mockImplementationOnce(() => {
        throw new Error('Unexpected runtime failure');
      });
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.controller.getState()).toMatchObject({
        errorCode: 'cloud_state_refresh_failed',
        errorRetryable: true
      });
      const requestsBeforeBackoff = h.cloudKit.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10000);
      expect(h.cloudKit.request.mock.calls).toHaveLength(requestsBeforeBackoff);
      await vi.advanceTimersByTimeAsync(20000);
      expect(h.controller.getState()).toMatchObject({
        user: { id: 'owner-a' },
        workbooks: [{ id: 'book-a' }]
      });
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });

  it('does not apply or broadcast a library result after disposal', async () => {
    vi.useFakeTimers();
    const h = pollingFixture();
    try {
      await h.controller.initialize();
      const held = h.hold('list');
      const polling = vi.advanceTimersByTimeAsync(10000);
      await held.started.promise;
      h.controller.dispose();
      h.sent.length = 0;
      held.response.resolve({ ok: true, workbooks: [] });
      await polling;
      expect(h.sent).toEqual([]);
      expect(h.controller.getState().workbooks).toMatchObject([{ id: 'book-a', revision: 1 }]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });
});

describe('desktop iCloud state controller', () => {
  it('waits for the renderer get-state handshake before making native requests', async () => {
    const handlers = new Map();
    const request = vi.fn(async ({ operation }) => {
      if (operation === 'status') {
        return {
          ok: true,
          account: { status: 'available', userId: 'icloud-owner-startup' },
          pendingCount: 0,
          lastSyncAt: '2026-08-28T08:01:00Z'
        };
      }
      if (operation === 'list') {
        return {
          ok: true,
          workbooks: [],
          pendingCount: 0,
          lastSyncAt: '2026-08-28T08:01:00Z'
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: { request },
      ipcMain: {
        handle(channel, handler) {
          handlers.set(channel, handler);
        }
      },
      BrowserWindow: { getAllWindows: () => [] }
    });

    controller.registerHandlers();
    expect(controller.getState()).toMatchObject({ status: 'initializing', error: '' });
    expect(controller.handleNativeEvent('cloudkit', { reason: 'fetched' })).toBe(true);
    await Promise.resolve();
    expect(request).not.toHaveBeenCalled();

    await expect(handlers.get(CLOUD_IPC_CHANNELS.getState)({ sender: {} })).resolves.toMatchObject({
      ok: true,
      state: {
        status: 'signed_in',
        user: { id: 'icloud-owner-startup' }
      }
    });
    expect(request.mock.calls[0][0]).toEqual({ operation: 'status' });
    expect(request.mock.calls[1][0]).toEqual({ operation: 'list', refresh: true });
    controller.dispose();
  });

  it('maps the system iCloud account to narrow renderer commands', async () => {
    const handlers = new Map();
    const sent = [];
    const assertTrustedSender = vi.fn();
    const request = vi.fn(async ({ operation }) => {
      if (operation === 'status') {
        return {
          ok: true,
          account: { status: 'available', userId: 'icloud-owner-1' },
          pendingCount: 1,
          lastSyncAt: '2026-08-28T08:01:00.000Z'
        };
      }
      if (operation === 'list') {
        return {
          ok: true,
          workbooks: [
            {
              id: 'workbook-cloudkit-1',
              name: 'Household',
              year: 2026,
              currency: 'PHP',
              revision: 3,
              updatedAt: '2026-08-28T08:00:00.000Z'
            }
          ],
          pendingCount: 1,
          lastSyncAt: '2026-08-28T08:01:00.000Z'
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    const controller = createCloudController({
      assertTrustedSender,
      cloudKit: { request },
      ipcMain: {
        handle(channel, handler) {
          handlers.set(channel, handler);
        }
      },
      BrowserWindow: {
        getAllWindows: () => [
          {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              send: (...args) => sent.push(args)
            }
          }
        ]
      }
    });

    controller.registerHandlers();
    await controller.initialize();

    expect([...handlers.keys()].sort()).toEqual(
      [
        CLOUD_IPC_CHANNELS.selectAccount,
        CLOUD_IPC_CHANNELS.signOut,
        CLOUD_IPC_CHANNELS.cancelAccountSignIn,
        CLOUD_IPC_CHANNELS.deleteWorkbook,
        CLOUD_IPC_CHANNELS.setConnection,
        CLOUD_IPC_CHANNELS.downloadConflictPackage,
        CLOUD_IPC_CHANNELS.downloadWorkbook,
        CLOUD_IPC_CHANNELS.getState,
        CLOUD_IPC_CHANNELS.listWorkbooks,
        CLOUD_IPC_CHANNELS.loadSyncState,
        CLOUD_IPC_CHANNELS.publishConflictNotice,
        CLOUD_IPC_CHANNELS.clearConflictNotice,
        CLOUD_IPC_CHANNELS.removeSyncState,
        CLOUD_IPC_CHANNELS.saveSyncState,
        CLOUD_IPC_CHANNELS.uploadWorkbook
      ].sort()
    );
    expect(controller.getState()).toMatchObject({
      configured: true,
      status: 'signed_in',
      user: { id: 'icloud-owner-1', provider: 'icloud' },
      pendingCount: 1,
      workbooks: [{ id: 'workbook-cloudkit-1', revision: 3 }]
    });
    expect(sent.at(-1)).toEqual([
      CLOUD_IPC_CHANNELS.stateChanged,
      expect.objectContaining({ status: 'signed_in' })
    ]);

    const result = await handlers.get(CLOUD_IPC_CHANNELS.getState)({ sender: {} });
    expect(assertTrustedSender).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ ok: true, state: { status: 'signed_in' } });

    expect(controller.handleNativeEvent('cloudkit', { reason: 'fetched' })).toBe(true);
    await vi.waitFor(() => {
      expect(request.mock.calls.filter(([payload]) => payload.operation === 'list')).toHaveLength(
        2
      );
    });
    controller.dispose();
    expect(controller.handleNativeEvent('cloudkit', { reason: 'fetched' })).toBe(false);
  });

  it('publishes an exact DELETE signal only after the native library refresh', async () => {
    const sent = [];
    let remotePresent = true;
    const request = vi.fn(async ({ operation }) => {
      if (operation === 'status') {
        return {
          ok: true,
          account: { status: 'available', userId: 'icloud-owner-1' },
          cloudEnvironment: 'Production'
        };
      }
      if (operation === 'list') {
        return {
          ok: true,
          workbooks: remotePresent
            ? [{ id: 'workbook-cloudkit-1', name: 'Household', revision: 3 }]
            : []
        };
      }
      throw new Error(`Unexpected operation: ${operation}`);
    });
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: { request },
      ipcMain: { handle() {} },
      BrowserWindow: {
        getAllWindows: () => [
          {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              send: (...args) => sent.push(args)
            }
          }
        ]
      }
    });
    await controller.initialize();
    remotePresent = false;

    expect(
      controller.handleNativeEvent('cloudkit', {
        reason: 'deleted',
        workbookId: 'workbook-cloudkit-1'
      })
    ).toBe(true);
    await vi.waitFor(() =>
      expect(sent.at(-1)).toEqual([
        CLOUD_IPC_CHANNELS.stateChanged,
        expect.objectContaining({
          workbooks: [],
          workbookChange: {
            sequence: 1,
            eventType: 'DELETE',
            workbookId: 'workbook-cloudkit-1',
            revision: 0,
            updatedAt: ''
          }
        })
      ])
    );
  });

  it('finishes account checks as unavailable instead of remaining in a loading state', async () => {
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: {
        request: async () => ({
          ok: true,
          account: { status: 'could_not_determine', userId: null },
          pendingCount: 0
        })
      },
      ipcMain: { handle() {} },
      BrowserWindow: { getAllWindows: () => [] }
    });

    expect(controller.getState().status).toBe('initializing');
    await controller.initialize();
    expect(controller.getState()).toMatchObject({
      status: 'unavailable',
      error: expect.stringContaining('could not determine')
    });
  });

  it('rejects an available account response without a verified private user ID', async () => {
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: {
        request: async () => ({
          ok: true,
          account: { status: 'available', userId: null },
          cloudEnvironment: 'Production',
          pendingCount: 0
        })
      },
      ipcMain: { handle() {} },
      BrowserWindow: { getAllWindows: () => [] }
    });

    await controller.initialize();
    expect(controller.getState()).toMatchObject({
      status: 'unavailable',
      user: null,
      error: expect.stringContaining('could not determine')
    });
  });

  it('keeps account connectivity separate from a retained terminal sync diagnosis', async () => {
    const detail =
      'Technical code: CKError.serverRejectedRequest. Deploy CavalryWorkbook to Production.';
    const controller = createCloudController({
      assertTrustedSender: () => {},
      cloudKit: {
        request: vi.fn(async ({ operation }) => {
          if (operation === 'status') {
            return {
              ok: true,
              account: { status: 'available', userId: 'icloud-owner-1' },
              error: 'iCloud needs a Cavalry database update.',
              code: 'cloud_database_update_required',
              errorDetails: detail,
              errorOperation: 'upload',
              errorWorkbookId: 'workbook-cloudkit-1',
              retryable: false
            };
          }
          if (operation === 'list') {
            return {
              ok: true,
              workbooks: [],
              pendingCount: 0,
              error: 'iCloud needs a Cavalry database update.',
              code: 'cloud_database_update_required',
              errorDetails: detail,
              errorOperation: 'upload',
              errorWorkbookId: 'workbook-cloudkit-1',
              retryable: false
            };
          }
          throw new Error(`Unexpected operation: ${operation}`);
        })
      },
      ipcMain: { handle() {} },
      BrowserWindow: { getAllWindows: () => [] }
    });

    await controller.initialize();

    expect(controller.getState()).toMatchObject({
      status: 'signed_in',
      user: { id: 'icloud-owner-1' },
      workbooks: [],
      error: 'iCloud needs a Cavalry database update.',
      errorCode: 'cloud_database_update_required',
      errorDetails: detail,
      errorRetryable: false,
      errorOperation: 'upload',
      errorWorkbookId: 'workbook-cloudkit-1'
    });
  });
});
