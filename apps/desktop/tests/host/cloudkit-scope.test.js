import { createWorkbook } from '@cavalry/finance-core';
import { serializeWorkbookForSave } from '@cavalry/finance-core/application/workbook/workbook-persistence-service.js';
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const {
  createCloudController,
  CLOUD_IPC_CHANNELS
} = require('../../src/host/cloud-controller.cjs');
const { createCloudWorkbookController } = require('../../src/host/cloud-workbook-controller.cjs');
const id = 'household';
const library = (revision) => ({ ok: true, workbooks: [{ id, revision }] });
const active = (userId = 'test-owner') => ({ ok: true, account: { status: 'available', userId } });
const downloaded = () => {
  const model = createWorkbook({ id, name: 'Family' });
  return {
    ok: true,
    workbook: {
      metadata: { id, revision: 3 },
      portableHtml: serializeWorkbookForSave(model, { rejectInvalid: true }).html
    }
  };
};

async function host(intercept) {
  const handlers = new Map();
  const controller = createCloudController({
    assertTrustedSender: vi.fn(),
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    cloudKit: {
      request: (payload) =>
        intercept(payload) ??
        (payload.operation === 'list'
          ? library(1)
          : payload.operation === 'set_connection'
            ? { ok: true, account: { status: 'disconnected' } }
            : active())
    }
  });
  controller.registerHandlers();
  await controller.initialize();
  return {
    controller,
    invoke: (name, args) => handlers.get(CLOUD_IPC_CHANNELS[name])({}, args)
  };
}

describe('iCloud readiness and scoped responses', () => {
  it('exposes queued native downloads as local work, including in workbook metadata', async () => {
    const fixture = { ...downloaded(), pending: true };
    const controller = createCloudWorkbookController({ cloudKit: { request: () => fixture } });
    await expect(controller.downloadWorkbook({ workbookId: id })).resolves.toMatchObject({
      ok: true,
      pending: true,
      metadata: { id, pending: true, inCloud: false, revision: 3 },
      workbook: { id }
    });
  });

  it.each([
    [12.5, 12.5],
    [-2, undefined],
    ['99', undefined],
    [Infinity, undefined]
  ])('passes only valid delays from the native store (%s seconds)', async (delay, expected) => {
    const controller = createCloudWorkbookController({
      cloudKit: {
        request: () => ({ ok: false, retryable: true, retryAfterSeconds: delay })
      }
    });
    const result = await controller.downloadWorkbook({ workbookId: id });
    expect(result.retryAfterSeconds).toBe(expected);
  });

  it.each(['downloadWorkbook', 'deleteWorkbook', 'downloadConflictPackage'])(
    'discards %s if the connection changes while native work is in flight',
    async (name) => {
      const pending = Promise.withResolvers();
      const { controller, invoke } = await host(({ operation }) =>
        ['list', 'status', 'set_connection'].includes(operation) ? undefined : pending.promise
      );
      try {
        const request = invoke(name, {
          workbookId: id,
          conflictNoticeId: 'conflict-1',
          expectedUserId: 'test-owner'
        });
        await invoke('setConnection', { enabled: false });
        pending.resolve(downloaded());
        const response = await request;
        expect(response).toMatchObject({
          ok: false,
          code: 'icloud_account_changed',
          state: { user: null, workbooks: [] }
        });
        expect(response).not.toHaveProperty('workbook');
      } finally {
        controller.dispose();
      }
    }
  );

  it('keeps the latest library if a manual check overtakes an earlier one', async () => {
    const pending = Promise.withResolvers();
    let reads = 0;
    const { controller, invoke } = await host(({ operation }) => {
      if (operation !== 'list') return;
      reads += 1;
      if (reads === 2) return pending.promise;
      return library(reads);
    });
    try {
      const slow = invoke('listWorkbooks');
      await vi.waitFor(() => expect(reads).toBe(2));
      await invoke('listWorkbooks');
      pending.resolve(library(2));
      const result = await slow;
      expect(result.workbooks[0].revision).toBe(3);
      expect(controller.getState().workbooks[0].revision).toBe(3);
    } finally {
      controller.dispose();
    }
  });

  it('ignores a stale owner and timestamp when account checks finish out of order', async () => {
    const pending = Promise.withResolvers();
    let status = 0;
    const { controller, invoke } = await host(({ operation }) => {
      if (operation !== 'status') return;
      status += 1;
      if (status === 2) return pending.promise;
      if (status === 3) return active('new-owner');
      return { ...active(), lastSyncAt: '2026-12-26T10:00:00Z' };
    });
    try {
      const slow = invoke('listWorkbooks');
      await invoke('listWorkbooks');
      pending.resolve(active());
      await slow;
      expect(controller.getState()).toMatchObject({ user: { id: 'new-owner' }, lastSyncAt: '' });
    } finally {
      controller.dispose();
    }
  });
});
