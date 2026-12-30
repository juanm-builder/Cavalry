import React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeMinimalWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { WorkbookProvider, useWorkbookSession } from '../../src/renderer/app/WorkbookProvider.jsx';
import { useCloudWorkbookController } from '../../src/renderer/app/use-cloud-workbook-controller.js';
import {
  readCloudWorkbookSyncState,
  writeCloudWorkbookAutoSyncPreference,
  writeCloudWorkbookSyncState
} from '../../src/renderer/app/cloud-workbook-sync-state.js';

async function session({
  paused = false,
  unchanged = false,
  rejectLocal = false,
  holdUpload = false
} = {}) {
  let quit;
  let emit;
  let fire;
  let remoteRevision = 1;
  const localWrites = [];
  const uploads = [];
  const recovery = [];
  const base = { ...makeMinimalWorkbook(), id: 'quit-test', name: 'Confirmed' };
  const edit = { ...base, name: 'Last edit' };
  const values = new Map();
  const storage = {
    getItem: (key) => values.get(key) || null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key)
  };
  writeCloudWorkbookSyncState(storage, 'owner', base.id, {
    revision: 1,
    baseRevision: 1,
    baseWorkbook: base
  });
  if (paused) writeCloudWorkbookAutoSyncPreference(storage, 'owner', base.id, false);
  const resolveUpload = Promise.withResolvers();
  const state = (revision) => ({
    configured: true,
    status: 'signed_in',
    user: { id: 'owner' },
    cloudEnvironment: 'Development',
    workbooks: [{ id: base.id, revision, inCloud: true }]
  });
  const ports = {
    lifecycle: {
      onBeforeExit(callback) {
        quit = callback;
        return () => {};
      }
    },
    workbookStorage: {
      async save(workbook) {
        localWrites.push(workbook.name);
        return rejectLocal ? { ok: false, error: 'Local save failed' } : { ok: true };
      }
    },
    browserCache: {
      async save(book, hint) {
        recovery.push({ book, hint });
        return { ok: false };
      }
    },
    cloud: {
      invoke: vi.fn(async (command, payload) => {
        if (command === 'getState') return { ok: true, state: state(remoteRevision) };
        if (command === 'downloadWorkbook')
          return {
            ok: true,
            state: state(remoteRevision),
            metadata: { id: base.id, revision: remoteRevision },
            workbook: { ...base, settings: { ...base.settings, usdToBaseRate: 61.55 } }
          };
        if (command === 'uploadWorkbook') {
          uploads.push({ payload, local: localWrites.at(-1) });
          if (holdUpload) await resolveUpload.promise;
          remoteRevision = payload.expectedRevision + 1;
          return {
            ok: true,
            metadata: { id: base.id, revision: remoteRevision },
            state: state(remoteRevision)
          };
        }
        throw Error(command);
      }),
      subscribe(listener) {
        emit = listener;
        return () => {};
      }
    }
  };
  const options = {
    scheduleTimer(callback) {
      fire = callback;
      return callback;
    },
    cancelTimer(callback) {
      if (fire === callback) fire = undefined;
    }
  };
  const view = renderHook(
    () => {
      const app = useWorkbookSession();
      const sync = useCloudWorkbookController({
        cloud: ports.cloud,
        workbook: app.workbook,
        setWorkbook: app.setWorkbook,
        saveWorkbook: app.saveWorkbook,
        saveStatus: app.saveStatus,
        localSaveSequence: app.state.save.localSaveSequence,
        savedWorkbookSyncRef: app.savedWorkbookSyncRef,
        syncStorage: storage,
        autoSyncSchedulerOptions: options
      });
      return { app, sync };
    },
    {
      wrapper: ({ children }) => (
        <WorkbookProvider initialSaveStatus="saved" initialWorkbook={base} ports={ports}>
          {children}
        </WorkbookProvider>
      )
    }
  );
  await waitFor(() => expect(view.result.current.sync.model.status).toBe('signed_in'));
  if (!unchanged) act(() => view.result.current.app.setWorkbook(edit));
  return {
    view,
    base,
    edit,
    uploads,
    recovery,
    storage,
    resolveUpload,
    localWrites,
    quit: () => quit(),
    update: () => quit({ reason: 'update' }),
    advanceRemote() {
      remoteRevision = 2;
      emit({ state: state(remoteRevision) });
    },
    debounce: () => fire()
  };
}
describe('cloud handoff of saved workbooks', () => {
  it('does not start a second upload while applying the merged workbook to the editor', async () => {
    const h = await session({ holdUpload: true });
    await act(async () => {
      await h.view.result.current.app.saveWorkbook();
    });
    act(() => h.advanceRemote());
    await act(async () => h.debounce());
    expect(h.view.result.current.app.workbook.settings.usdToBaseRate).toBe(61.55);
    expect(h.view.result.current.app.workbook.name).toBe(h.edit.name);
    expect(h.uploads).toHaveLength(1);
    expect(h.uploads[0].payload.expectedRevision).toBe(2);
    await act(async () => h.resolveUpload.resolve());
    expect(h.uploads).toHaveLength(1);
    expect(h.view.result.current.sync.model.current.status).toBe('synced');
    expect(readCloudWorkbookSyncState(h.storage, 'owner', h.base.id).baseRevision).toBe(3);
  });

  it('does not turn a clean update restart into a new recovery save, file write or upload', async () => {
    const h = await session({ unchanged: true });
    await act(async () => {
      expect(await h.update()).toMatchObject({ ok: true, unchanged: true });
      expect(await h.update()).toMatchObject({ ok: true, unchanged: true });
    });
    expect(h.recovery).toEqual([]);
    expect(h.localWrites).toEqual([]);
    expect(h.uploads).toEqual([]);
    expect(h.view.result.current.app.state.save.localSaveSequence).toBe(0);
  });

  it('persists an edit between the two update checks exactly once', async () => {
    const h = await session({ unchanged: true });
    await act(async () => {
      await h.update();
      h.view.result.current.app.setWorkbook(h.edit);
      expect(await h.update()).toMatchObject({ ok: true });
    });
    expect(h.localWrites).toEqual(['Last edit']);
    expect(h.uploads.map((row) => row.payload.workbook.name)).toEqual(['Last edit']);
    expect(h.recovery).toHaveLength(1);
  });

  it('sends the last changed snapshot immediately after local durability', async () => {
    const h = await session();
    await act(async () => expect(await h.quit()).toMatchObject({ ok: true }));
    expect(h.recovery[0]).toEqual({
      book: h.edit,
      hint: { accountId: 'owner', cloudEnvironment: 'Development', baseRevision: 1 }
    });
    expect(h.uploads).toEqual([
      {
        payload: expect.objectContaining({
          workbook: h.edit,
          expectedRevision: 1,
          expectedUserId: 'owner'
        }),
        local: 'Last edit'
      }
    ]);
    expect(readCloudWorkbookSyncState(h.storage, 'owner', h.base.id).baseRevision).toBe(2);
    expect(h.view.result.current.sync.model.current.status).toBe('synced');
  });

  it('captures an edit even when quit is requested before React renders it', async () => {
    const h = await session({ unchanged: true });
    await act(async () => {
      h.view.result.current.app.setWorkbook(h.edit);
      expect(await h.quit()).toMatchObject({ ok: true });
    });
    expect(h.recovery.at(-1).hint).toMatchObject({ accountId: 'owner', baseRevision: 1 });
    expect(h.uploads.map((row) => row.payload.workbook.name)).toEqual(['Last edit']);
  });

  it('coalesces a scheduled local autosave when the window closes in the same turn', async () => {
    const h = await session();
    await act(async () => {
      const scheduled = h.view.result.current.app.scheduleWorkbookSave();
      expect(await h.quit()).toMatchObject({ ok: true });
      await scheduled;
    });
    expect(h.uploads).toHaveLength(1);
    expect(h.view.result.current.sync.model.current.status).toBe('synced');
  });

  it('drains a saved edit waiting in the normal debounce window', async () => {
    const h = await session();
    await act(async () => {
      await h.view.result.current.app.saveWorkbook();
    });
    expect(h.uploads).toHaveLength(0);
    await act(async () => expect(await h.quit()).toMatchObject({ ok: true }));
    expect(h.uploads).toHaveLength(1);
    expect(h.view.result.current.sync.model.current.status).toBe('synced');
  });

  it.each([{ paused: true }, { unchanged: true }, { rejectLocal: true }])(
    'skips a handoff for %j',
    async (options) => {
      const h = await session(options);
      await act(async () => expect(await h.quit()).toMatchObject({ ok: !options.rejectLocal }));
      expect(h.uploads).toHaveLength(0);
      expect(h.view.result.current.sync.model.current.status).not.toBe('waiting');
    }
  );

  it('allows a locally durable quit while the transport remains unavailable', async () => {
    const h = await session({ holdUpload: true });
    vi.useFakeTimers();
    try {
      await act(async () => {
        const exiting = h.quit();
        await vi.advanceTimersByTimeAsync(1501);
        expect(await exiting).toMatchObject({ ok: true });
      });
      expect(h.uploads).toHaveLength(1);
      expect(readCloudWorkbookSyncState(h.storage, 'owner', h.base.id).baseRevision).toBe(1);
      await act(async () => h.resolveUpload.resolve());
    } finally {
      vi.useRealTimers();
    }
  });
});
