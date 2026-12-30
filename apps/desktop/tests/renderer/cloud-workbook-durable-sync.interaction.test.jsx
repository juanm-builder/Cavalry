import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useCloudWorkbookController } from '../../src/renderer/app/use-cloud-workbook-controller.js';
import {
  cloneFixture,
  makeMinimalWorkbook
} from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';

const ACCOUNT_ID = 'user-1';
const WORKBOOK_ID = 'cloud-workbook';
const CLOUD_ENVIRONMENT = 'Production';

function workbook(name = 'Main Plan') {
  const result = cloneFixture(makeMinimalWorkbook());
  result.id = WORKBOOK_ID;
  result.name = name;
  return result;
}

function transaction(description) {
  return {
    id: 'shared-transaction',
    date: '2026-08-31',
    description,
    lines: []
  };
}

function cloudState(revision = 0) {
  return {
    configured: true,
    status: 'signed_in',
    cloudEnvironment: CLOUD_ENVIRONMENT,
    user: { id: ACCOUNT_ID, name: 'iCloud' },
    workbooks: revision ? [{ id: WORKBOOK_ID, name: 'Main Plan', revision, pending: false }] : [],
    pendingCount: 0
  };
}

function durableEnvelope({
  revision = null,
  baseWorkbook = null,
  remoteDeleted = false,
  autoSyncEnabled = true
} = {}) {
  return {
    version: 1,
    cloudEnvironment: CLOUD_ENVIRONMENT,
    accountId: ACCOUNT_ID,
    workbookId: WORKBOOK_ID,
    syncState:
      revision || remoteDeleted
        ? {
            version: 1,
            revision,
            conflict: false,
            ...(remoteDeleted ? { remoteDeleted: true } : {}),
            ...(baseWorkbook
              ? { baseRevision: revision, baseWorkbook: structuredClone(baseWorkbook) }
              : {})
          }
        : null,
    autoSyncEnabled
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function autoSyncTimers() {
  const timers = [];
  return {
    options: {
      scheduleTimer(callback, delay) {
        const timer = { callback, delay, canceled: false };
        timers.push(timer);
        return timer;
      },
      cancelTimer(timer) {
        timer.canceled = true;
      }
    },
    hasPending() {
      return timers.some((timer) => !timer.canceled);
    },
    runLatest() {
      const timer = [...timers].reverse().find((candidate) => !candidate.canceled);
      if (!timer) throw new Error('Expected an automatic iCloud sync timer.');
      timer.canceled = true;
      timer.callback();
      return timer;
    }
  };
}

function durableCloudHarness({
  initialEnvelope = null,
  initialState = cloudState(),
  firstLoad = null,
  failSaves = false,
  handleCloudCommand = null
} = {}) {
  let stored = initialEnvelope ? structuredClone(initialEnvelope) : null;
  let state = structuredClone(initialState);
  let firstLoadPending = firstLoad;
  const listeners = new Set();
  const invoke = vi.fn(async (command, payload = {}) => {
    if (command === 'getState' || command === 'listWorkbooks') {
      return { ok: true, state: structuredClone(state) };
    }
    if (command === 'loadSyncState') {
      if (firstLoadPending) {
        const pending = firstLoadPending;
        firstLoadPending = null;
        return pending.promise;
      }
      return stored
        ? { ok: true, status: 'loaded', envelope: structuredClone(stored) }
        : { ok: true, status: 'missing', envelope: null };
    }
    if (command === 'saveSyncState') {
      if (typeof failSaves === 'function' ? failSaves() : failSaves) {
        return {
          ok: false,
          code: 'cloud_sync_state_save_failed',
          error: 'Application Support is read-only.'
        };
      }
      stored = {
        version: 1,
        cloudEnvironment: CLOUD_ENVIRONMENT,
        accountId: ACCOUNT_ID,
        workbookId: payload.workbookId,
        syncState: payload.syncState ? structuredClone(payload.syncState) : null,
        autoSyncEnabled: payload.autoSyncEnabled !== false
      };
      return { ok: true, status: 'saved', envelope: structuredClone(stored) };
    }
    if (command === 'removeSyncState') {
      stored = null;
      return { ok: true, status: 'removed' };
    }
    if (typeof handleCloudCommand === 'function') {
      const result = await handleCloudCommand(command, payload, {
        getState: () => state,
        setState: (nextState) => {
          state = structuredClone(nextState);
        }
      });
      if (result) return result;
    }
    return { ok: false, code: 'unexpected_command', error: `Unexpected ${command}` };
  });
  return {
    cloud: {
      invoke,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    },
    invoke,
    publish(nextState) {
      state = structuredClone(nextState);
      listeners.forEach((listener) => listener(structuredClone(state)));
    },
    stored: () => (stored ? structuredClone(stored) : null)
  };
}

beforeEach(() => {
  try {
    window.localStorage.clear();
  } catch (_error) {
    // The durable host remains the authoritative test surface.
  }
});

describe('durable cloud workbook controller integration', () => {
  it.each([
    ['on reopening after an update', true],
    ['when Sync Now is pressed', false]
  ])(
    'recovers a confirmed phone entry missing from a same-revision file %s',
    async (_, automatic) => {
      const older = { ...workbook(), updatedAt: '2026-08-29T09:00:00Z', transactions: [] };
      const confirmed = {
        ...older,
        updatedAt: '2026-08-31T09:00:00Z',
        transactions: [transaction('Phone entry')]
      };
      const host = durableCloudHarness({
        initialState: cloudState(4),
        initialEnvelope: durableEnvelope({
          revision: 4,
          baseWorkbook: confirmed,
          autoSyncEnabled: automatic
        }),
        handleCloudCommand: (command) => {
          if (command === 'downloadWorkbook') {
            return { ok: true, workbook: confirmed, metadata: { id: WORKBOOK_ID, revision: 4 } };
          }
          if (command === 'uploadWorkbook') {
            return { ok: true, metadata: { id: WORKBOOK_ID, revision: 5 } };
          }
        }
      });
      const saveWorkbook = vi.fn().mockResolvedValue({ ok: true });
      const setWorkbook = vi.fn();
      const hook = renderHook(() =>
        useCloudWorkbookController({
          cloud: host.cloud,
          workbook: older,
          saveStatus: 'saved',
          saveWorkbook,
          setWorkbook
        })
      );
      await waitFor(() =>
        expect(host.invoke.mock.calls.some(([op]) => op === 'loadSyncState')).toBe(true)
      );
      await act(async () => {});
      if (!automatic) {
        expect(saveWorkbook).not.toHaveBeenCalled();
        let outcome;
        await act(async () => {
          outcome = await hook.result.current.execute('upload');
        });
        expect(outcome).toMatchObject({ ok: true });
      }
      expect(host.invoke.mock.calls.filter(([op]) => op === 'uploadWorkbook')).toHaveLength(0);
      await waitFor(() => expect(saveWorkbook).toHaveBeenCalledWith(confirmed));
      expect(setWorkbook).toHaveBeenCalledWith(
        confirmed,
        expect.objectContaining({ source: 'cloud-merge' })
      );
      expect(host.stored().syncState).toMatchObject({ baseRevision: 4, baseWorkbook: confirmed });
      hook.unmount();
    }
  );

  it('retries the failed durable scope instead of refreshing the iCloud library', async () => {
    let rejectSaves = true;
    const localWorkbook = workbook();
    const timers = autoSyncTimers();
    const host = durableCloudHarness({
      initialState: cloudState(),
      failSaves: () => rejectSaves
    });
    const { result } = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        autoSyncSchedulerOptions: timers.options
      })
    );

    await waitFor(() =>
      expect(result.current.model).toMatchObject({
        errorCode: 'cloud_sync_state_save_failed',
        errorOperation: 'sync-state'
      })
    );
    const listCallsBeforeRetry = host.invoke.mock.calls.filter(
      ([command]) => command === 'listWorkbooks'
    ).length;
    rejectSaves = false;

    let retryResult;
    await act(async () => {
      retryResult = await result.current.execute('retry-sync-state');
    });

    expect(retryResult).toMatchObject({ ok: true });
    expect(result.current.model).toMatchObject({
      error: '',
      notice: 'iCloud sync recovered.'
    });
    expect(host.invoke.mock.calls.filter(([command]) => command === 'listWorkbooks')).toHaveLength(
      listCallsBeforeRetry
    );
    expect(host.invoke).toHaveBeenCalledWith('saveSyncState', {
      expectedUserId: 'user-1',
      workbookId: WORKBOOK_ID,
      syncState: null,
      autoSyncEnabled: true
    });
    expect(host.stored()).toEqual(durableEnvelope());
  });

  it.each([
    ['the same confirmed branch', {}, true],
    ['another owner', { accountId: 'user-2' }, false],
    ['another environment', { cloudEnvironment: 'Development' }, false],
    ['an already acknowledged write', { baseRevision: 1 }, false],
    ['paused autosave', {}, false, true]
  ])(
    'resumes a local save after an interrupted close only for %s',
    async (_label, patch, shouldSend, paused = false) => {
      const timers = autoSyncTimers();
      const base = workbook();
      const edited = workbook('Edit before closing');
      const handoff = {
        accountId: ACCOUNT_ID,
        cloudEnvironment: CLOUD_ENVIRONMENT,
        baseRevision: 2,
        ...patch
      };
      const h = durableCloudHarness({
        initialEnvelope: durableEnvelope({
          revision: 2,
          baseWorkbook: base,
          autoSyncEnabled: !paused
        }),
        initialState: cloudState(2),
        handleCloudCommand(command, payload, host) {
          if (command === 'uploadWorkbook') {
            host.setState(cloudState(3));
            return { ok: true, metadata: { id: WORKBOOK_ID, revision: 3 }, state: host.getState() };
          }
        }
      });
      const hook = renderHook(() =>
        useCloudWorkbookController({
          cloud: h.cloud,
          workbook: edited,
          saveStatus: 'saved',
          recoveryHandoff: handoff,
          autoSyncSchedulerOptions: timers.options
        })
      );
      await waitFor(() =>
        expect(h.invoke.mock.calls.some(([op]) => op === 'loadSyncState')).toBe(true)
      );
      await act(async () => {});
      if (shouldSend) {
        await waitFor(() => expect(hook.result.current.model.current.status).toBe('waiting'));
        await act(async () => timers.runLatest());
        await waitFor(() => expect(h.stored().syncState.baseRevision).toBe(3));
        expect(h.stored().syncState.baseWorkbook.name).toBe(edited.name);
      }
      expect(h.invoke.mock.calls.filter(([op]) => op === 'uploadWorkbook')).toHaveLength(
        shouldSend ? 1 : 0
      );
      expect(timers.hasPending()).toBe(false);
      hook.unmount();
    }
  );

  it('rechecks a pending launch handoff once a temporarily unavailable account is healthy', async () => {
    const timers = autoSyncTimers();
    const base = workbook();
    const edited = workbook('New local edit');
    const handoff = { accountId: ACCOUNT_ID, cloudEnvironment: CLOUD_ENVIRONMENT, baseRevision: 2 };
    const h = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: base }),
      initialState: { ...cloudState(2), error: 'Offline', errorRetryable: true }
    });
    const hook = renderHook(() =>
      useCloudWorkbookController({
        cloud: h.cloud,
        workbook: edited,
        saveStatus: 'saved',
        recoveryHandoff: handoff,
        autoSyncSchedulerOptions: timers.options
      })
    );
    await waitFor(() =>
      expect(h.invoke.mock.calls.some(([op]) => op === 'loadSyncState')).toBe(true)
    );
    expect(timers.hasPending()).toBe(false);
    act(() => h.publish(cloudState(2)));
    await waitFor(() => expect(timers.hasPending()).toBe(true));
    hook.unmount();
  });

  it('does not enroll a saved workbook before durable anchor hydration finishes', async () => {
    const pendingLoad = deferred();
    const timers = autoSyncTimers();
    const localWorkbook = workbook();
    const host = durableCloudHarness({
      firstLoad: pendingLoad,
      handleCloudCommand(command, payload, controls) {
        if (command !== 'uploadWorkbook') return null;
        const nextState = cloudState(1);
        controls.setState(nextState);
        return {
          ok: true,
          metadata: { id: payload.workbook.id, revision: 1 },
          state: nextState
        };
      }
    });
    renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        autoSyncSchedulerOptions: timers.options
      })
    );

    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );
    expect(timers.hasPending()).toBe(false);
    expect(host.invoke).not.toHaveBeenCalledWith('uploadWorkbook', expect.anything());

    await act(async () => {
      pendingLoad.resolve({ ok: true, status: 'missing', envelope: null });
      await pendingLoad.promise;
    });
    await waitFor(() => expect(timers.hasPending()).toBe(true));
    await act(async () => {
      timers.runLatest();
      await waitFor(() =>
        expect(host.invoke).toHaveBeenCalledWith('uploadWorkbook', {
          expectedUserId: 'user-1',
          workbook: localWorkbook,
          expectedRevision: null
        })
      );
    });
  });

  it('does not pull a newer iCloud revision before durable anchor hydration finishes', async () => {
    const pendingLoad = deferred();
    const baseWorkbook = workbook('Revision one');
    const remoteWorkbook = workbook('Revision two');
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const setWorkbook = vi.fn((nextWorkbook) => nextWorkbook);
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 1, baseWorkbook }),
      initialState: cloudState(2),
      firstLoad: pendingLoad,
      handleCloudCommand(command) {
        if (command !== 'downloadWorkbook') return null;
        return {
          ok: true,
          workbook: remoteWorkbook,
          metadata: { id: WORKBOOK_ID, revision: 2 },
          state: cloudState(2)
        };
      }
    });
    renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: baseWorkbook,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook
      })
    );

    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );
    expect(host.invoke).not.toHaveBeenCalledWith('downloadWorkbook', expect.anything());

    await act(async () => {
      pendingLoad.resolve({
        ok: true,
        status: 'loaded',
        envelope: durableEnvelope({ revision: 1, baseWorkbook })
      });
      await pendingLoad.promise;
    });
    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('downloadWorkbook', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );
    await waitFor(() => expect(saveWorkbook).toHaveBeenCalledWith(remoteWorkbook));
    expect(setWorkbook).toHaveBeenCalledWith(remoteWorkbook, {
      source: 'cloud-merge',
      markDirty: true
    });
  });

  it('resolves an explicit Sync CAS conflict through the prefer-local reconciler', async () => {
    const baseWorkbook = workbook('Shared Plan');
    baseWorkbook.transactions = [transaction('Original')];
    const localWorkbook = cloneFixture(baseWorkbook);
    localWorkbook.transactions[0].description = 'Mac winner';
    const remoteWorkbook = cloneFixture(baseWorkbook);
    remoteWorkbook.transactions[0].description = 'iPhone value';
    let uploadAttempt = 0;
    let reconciledUpload = null;
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook }),
      initialState: cloudState(2),
      handleCloudCommand(command, payload, controls) {
        if (command === 'downloadWorkbook') {
          return {
            ok: true,
            workbook: remoteWorkbook,
            metadata: { id: WORKBOOK_ID, revision: 3 },
            state: cloudState(3)
          };
        }
        if (command === 'uploadWorkbook') {
          uploadAttempt += 1;
          if (uploadAttempt === 1) {
            controls.setState(cloudState(3));
            return {
              ok: false,
              conflict: true,
              code: 'workbook_revision_conflict',
              state: cloudState(3)
            };
          }
          reconciledUpload = structuredClone(payload);
          controls.setState(cloudState(4));
          return {
            ok: true,
            metadata: { id: WORKBOOK_ID, revision: 4 },
            state: cloudState(4)
          };
        }
        return null;
      }
    });
    const { result } = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        saveWorkbook: vi.fn(async () => ({ ok: true })),
        setWorkbook: vi.fn((nextWorkbook) => nextWorkbook)
      })
    );
    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );

    let syncResult;
    await act(async () => {
      syncResult = await result.current.execute('upload');
    });

    expect(syncResult).toMatchObject({ ok: true });
    expect(host.invoke).toHaveBeenCalledWith('uploadWorkbook', {
      expectedUserId: 'user-1',
      workbook: localWorkbook,
      expectedRevision: 2
    });
    expect(reconciledUpload).toMatchObject({
      expectedRevision: 3,
      conflictResolution: 'keep_local'
    });
    expect(reconciledUpload.workbook.transactions[0].description).toBe('Mac winner');
    expect(result.current.model.current.conflict).toBe(false);
    expect(host.stored()).toMatchObject({
      syncState: { revision: 4, conflict: false, baseRevision: 4 },
      autoSyncEnabled: true
    });
  });

  it.each(['clean', 'edit', 'undo'])(
    'keeps a protective save local and still syncs the latest real edit (%s)',
    async (kind) => {
      const timers = autoSyncTimers();
      const base = workbook();
      const host = durableCloudHarness({
        initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: base }),
        initialState: cloudState(2),
        handleCloudCommand(command, payload, controls) {
          if (command !== 'uploadWorkbook') return null;
          controls.setState(cloudState(3));
          return {
            ok: true,
            metadata: { id: WORKBOOK_ID, revision: 3 },
            state: controls.getState()
          };
        }
      });
      const hook = renderHook(
        (props) =>
          useCloudWorkbookController({
            cloud: host.cloud,
            saveStatus: 'saved',
            localSaveWasClean: true,
            autoSyncSchedulerOptions: timers.options,
            ...props
          }),
        { initialProps: { workbook: base, localSaveSequence: 0 } }
      );
      await waitFor(() => expect(hook.result.current.model.current.status).toBe('synced'));
      await act(async () => {});
      // The native bridge may return identical JSON in a different key order.
      const copy = Object.fromEntries(Object.entries(structuredClone(base)).reverse());
      const uploads = () => host.invoke.mock.calls.filter(([op]) => op === 'uploadWorkbook');
      if (kind === 'clean') {
        hook.rerender({ workbook: copy, localSaveSequence: 1 });
        hook.rerender({ workbook: structuredClone(copy), localSaveSequence: 2 });
        await act(async () => {});
        expect(timers.hasPending()).toBe(false);
        expect(uploads()).toHaveLength(0);
        expect(host.stored().syncState.revision).toBe(2);
        return;
      }
      // Neither name nor updatedAt changed. A timestamp shortcut would lose this edit.
      const edited = { ...copy, settings: { ...copy.settings, notes: 'real change' } };
      hook.rerender({ workbook: edited, localSaveSequence: 1 });
      await waitFor(() => expect(timers.hasPending()).toBe(true));
      if (kind === 'undo') hook.rerender({ workbook: copy, localSaveSequence: 2 });
      await act(async () => timers.runLatest());
      await waitFor(() => expect(uploads()).toHaveLength(1));
      expect(uploads()[0][1]).toEqual({
        expectedUserId: ACCOUNT_ID,
        expectedRevision: 2,
        workbook: kind === 'undo' ? base : edited
      });
      await waitFor(() => expect(host.stored().syncState.revision).toBe(3));
      expect(host.stored().syncState.baseWorkbook).toEqual(kind === 'undo' ? base : edited);
    }
  );

  it('blocks later automatic sync after a durable save failure without changing the workbook', async () => {
    const timers = autoSyncTimers();
    const baseWorkbook = workbook('Revision two');
    const setWorkbook = vi.fn();
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook }),
      initialState: cloudState(2),
      failSaves: true,
      handleCloudCommand(command, payload, controls) {
        if (command !== 'uploadWorkbook') return null;
        const nextState = cloudState(3);
        controls.setState(nextState);
        return {
          ok: true,
          metadata: { id: payload.workbook.id, revision: 3 },
          state: nextState
        };
      }
    });
    const hook = renderHook(
      ({ currentWorkbook, localSaveSequence }) =>
        useCloudWorkbookController({
          cloud: host.cloud,
          workbook: currentWorkbook,
          saveStatus: 'saved',
          localSaveSequence,
          saveWorkbook,
          setWorkbook,
          autoSyncSchedulerOptions: timers.options
        }),
      { initialProps: { currentWorkbook: baseWorkbook, localSaveSequence: 0 } }
    );
    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );

    const firstEdit = { ...baseWorkbook, name: 'First saved edit' };
    hook.rerender({ currentWorkbook: firstEdit, localSaveSequence: 1 });
    await waitFor(() => expect(timers.hasPending()).toBe(true));
    await act(async () => {
      timers.runLatest();
      await waitFor(() =>
        expect(host.invoke).toHaveBeenCalledWith('saveSyncState', expect.anything())
      );
    });
    await waitFor(() => expect(timers.hasPending()).toBe(false));

    const secondEdit = { ...baseWorkbook, name: 'Second saved edit' };
    hook.rerender({ currentWorkbook: secondEdit, localSaveSequence: 2 });
    await act(async () => Promise.resolve());
    expect(timers.hasPending()).toBe(false);
    expect(host.invoke.mock.calls.filter(([command]) => command === 'uploadWorkbook')).toHaveLength(
      1
    );
    expect(setWorkbook).not.toHaveBeenCalled();
    expect(saveWorkbook).not.toHaveBeenCalled();
    expect(hook.result.current.model.current.workbookId).toBe(WORKBOOK_ID);
  });

  it.each(['saved', 'dirty'])(
    'persists an exact remote deletion for a %s local copy without replacing it',
    async (saveStatus) => {
      const timers = autoSyncTimers();
      const localWorkbook = workbook('Local survivor');
      const saveWorkbook = vi.fn(async () => ({ ok: true }));
      const setWorkbook = vi.fn();
      const host = durableCloudHarness({
        initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: localWorkbook }),
        initialState: cloudState(2)
      });
      const hook = renderHook(
        ({ currentWorkbook, localSaveSequence }) =>
          useCloudWorkbookController({
            cloud: host.cloud,
            workbook: currentWorkbook,
            saveStatus,
            localSaveSequence,
            saveWorkbook,
            setWorkbook,
            autoSyncSchedulerOptions: timers.options
          }),
        { initialProps: { currentWorkbook: localWorkbook, localSaveSequence: 0 } }
      );
      await waitFor(() =>
        expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
          expectedUserId: 'user-1',
          workbookId: WORKBOOK_ID
        })
      );

      act(() => {
        host.publish({
          ...cloudState(),
          workbookChange: {
            sequence: 1,
            eventType: 'DELETE',
            workbookId: WORKBOOK_ID,
            revision: 0
          }
        });
      });

      await waitFor(() =>
        expect(host.stored()).toMatchObject({
          syncState: { revision: null, conflict: false, remoteDeleted: true },
          autoSyncEnabled: false
        })
      );
      expect(hook.result.current.model.current).toMatchObject({
        linked: false,
        remoteDeleted: true,
        autoSyncEnabled: false,
        status: 'local_only'
      });
      expect(saveWorkbook).not.toHaveBeenCalled();
      expect(setWorkbook).not.toHaveBeenCalled();

      hook.rerender({
        currentWorkbook: { ...localWorkbook, name: 'Still local' },
        localSaveSequence: 1
      });
      await act(async () => Promise.resolve());
      expect(timers.hasPending()).toBe(false);
      expect(host.invoke).not.toHaveBeenCalledWith('uploadWorkbook', expect.anything());
    }
  );

  it('confirms a missed deletion by exact record lookup before persisting the tombstone', async () => {
    const localWorkbook = workbook('Local survivor');
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: localWorkbook }),
      initialState: cloudState(),
      handleCloudCommand(command) {
        if (command !== 'downloadWorkbook') return null;
        return {
          ok: false,
          code: 'cloud_workbook_not_found',
          error: 'That workbook is no longer in iCloud.'
        };
      }
    });
    const { result } = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'dirty'
      })
    );

    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('downloadWorkbook', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );
    await waitFor(() =>
      expect(host.stored()).toMatchObject({
        syncState: { remoteDeleted: true },
        autoSyncEnabled: false
      })
    );
    expect(result.current.model.current).toMatchObject({
      remoteDeleted: true,
      linked: false,
      autoSyncEnabled: false
    });
  });

  it('repairs a stale lower library revision from an exact current download', async () => {
    const localWorkbook = workbook('Revision two');
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: localWorkbook }),
      initialState: cloudState(1),
      handleCloudCommand(command, _payload, controls) {
        if (command !== 'downloadWorkbook') return null;
        controls.setState(cloudState(2));
        return {
          ok: true,
          workbook: structuredClone(localWorkbook),
          metadata: { id: WORKBOOK_ID, revision: 2 },
          state: cloudState(2)
        };
      }
    });
    const setWorkbook = vi.fn();
    const { result } = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        setWorkbook
      })
    );

    await waitFor(() => expect(result.current.model.current.revision).toBe(2));
    expect(result.current.model.current).toMatchObject({
      status: 'synced',
      syncBlocked: false
    });
    expect(host.stored()).toMatchObject({ syncState: { revision: 2, conflict: false } });
    expect(setWorkbook).not.toHaveBeenCalled();
  });

  it('reuses a single exact lookup when a stale list hides a newer copy', async () => {
    const local = workbook('Revision three');
    const latest = workbook('Revision four');
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const host = durableCloudHarness({
      initialState: cloudState(2),
      initialEnvelope: durableEnvelope({ revision: 3, baseWorkbook: local }),
      handleCloudCommand(command, payload, controls) {
        if (command !== 'downloadWorkbook') return null;
        controls.setState(cloudState(4));
        return {
          ok: true,
          workbook: latest,
          metadata: { id: WORKBOOK_ID, revision: 4 },
          state: cloudState(4)
        };
      }
    });
    renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: local,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook: vi.fn()
      })
    );
    await waitFor(() => expect(host.stored().syncState.baseRevision).toBe(4));
    expect(host.invoke.mock.calls.filter(([command]) => command === 'downloadWorkbook')).toEqual([
      ['downloadWorkbook', { workbookId: WORKBOOK_ID, expectedUserId: ACCOUNT_ID, refresh: true }]
    ]);
    expect(saveWorkbook).toHaveBeenCalledTimes(1);
    expect(saveWorkbook).toHaveBeenCalledWith(latest);
  });

  it('does not auto-apply a recovered record when automatic sync is paused', async () => {
    const local = workbook('Local');
    const saveWorkbook = vi.fn();
    const host = durableCloudHarness({
      initialState: cloudState(),
      initialEnvelope: durableEnvelope({
        revision: 2,
        baseWorkbook: local,
        autoSyncEnabled: false
      }),
      handleCloudCommand(command) {
        if (command === 'downloadWorkbook')
          return {
            ok: true,
            workbook: workbook('New'),
            metadata: { id: WORKBOOK_ID, revision: 3 },
            state: cloudState(3)
          };
      }
    });
    const hook = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: local,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook: vi.fn()
      })
    );
    await waitFor(() => expect(hook.result.current.model.current.revision).toBe(3));
    expect(saveWorkbook).not.toHaveBeenCalled();
    expect(host.stored().syncState.revision).toBe(2);
  });

  it('merges a confirmed phone edit with several higher, unconfirmed local proposals', async () => {
    const base = workbook();
    const local = workbook('New name on Mac');
    const phone = workbook();
    phone.transactions = [transaction('Paid on phone')];
    const envelope = durableEnvelope({ revision: 6, baseWorkbook: base });
    envelope.syncState.baseRevision = 3;
    const remote = cloudState(4);
    remote.workbooks[0].conflict = true;
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const host = durableCloudHarness({
      initialState: remote,
      initialEnvelope: envelope,
      handleCloudCommand(command, payload, controls) {
        if (command === 'downloadWorkbook')
          return {
            ok: true,
            workbook: phone,
            metadata: { id: WORKBOOK_ID, revision: 4 },
            state: cloudState(4)
          };
        if (command === 'uploadWorkbook') {
          controls.setState(cloudState(5));
          return { ok: true, metadata: { id: WORKBOOK_ID, revision: 5 }, state: cloudState(5) };
        }
      }
    });
    renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: local,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook: vi.fn()
      })
    );
    await waitFor(() => expect(host.stored().syncState.baseRevision).toBe(5));
    const both = expect.objectContaining({ name: local.name, transactions: phone.transactions });
    expect(host.invoke).toHaveBeenCalledWith(
      'uploadWorkbook',
      expect.objectContaining({ expectedRevision: 4, workbook: both })
    );
    expect(host.stored().syncState).toMatchObject({
      revision: 5,
      conflict: false,
      baseWorkbook: both
    });
  });

  it('fails closed when an exact iCloud revision is below the durable anchor', async () => {
    const localWorkbook = workbook('Mac revision two');
    const remoteWorkbook = workbook('Recreated iCloud revision one');
    const timers = autoSyncTimers();
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: localWorkbook }),
      initialState: cloudState(1),
      handleCloudCommand(command) {
        if (command !== 'downloadWorkbook') return null;
        return {
          ok: true,
          workbook: structuredClone(remoteWorkbook),
          metadata: { id: WORKBOOK_ID, revision: 1 },
          state: cloudState(1)
        };
      }
    });
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const setWorkbook = vi.fn();
    const { result } = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook,
        autoSyncSchedulerOptions: timers.options
      })
    );

    await waitFor(() => expect(result.current.model.errorCode).toBe('cloud_revision_regressed'));
    await waitFor(() => expect(result.current.model.current.conflict).toBe(true));
    expect(result.current.model.current).toMatchObject({
      conflict: true,
      status: 'conflict'
    });
    expect(host.stored()).toMatchObject({
      syncState: { revision: 2, conflict: true },
      autoSyncEnabled: true
    });
    expect(timers.hasPending()).toBe(false);
    expect(saveWorkbook).not.toHaveBeenCalled();
    expect(setWorkbook).not.toHaveBeenCalled();
    expect(result.current.model.error).toContain('older copy');
  });

  it('persists remoteDeleted and autosave-off across a controller restart', async () => {
    const timers = autoSyncTimers();
    const localWorkbook = workbook();
    const host = durableCloudHarness({
      initialEnvelope: durableEnvelope({ revision: 2, baseWorkbook: localWorkbook }),
      initialState: cloudState(2),
      handleCloudCommand(command, _payload, controls) {
        if (command !== 'deleteWorkbook') return null;
        controls.setState(cloudState());
        return { ok: true, id: WORKBOOK_ID, state: cloudState() };
      }
    });
    const first = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        autoSyncSchedulerOptions: timers.options
      })
    );
    await waitFor(() =>
      expect(host.invoke).toHaveBeenCalledWith('loadSyncState', {
        expectedUserId: 'user-1',
        workbookId: WORKBOOK_ID
      })
    );
    await act(async () => {
      await first.result.current.execute('delete', { workbookId: WORKBOOK_ID });
    });
    expect(host.stored()).toMatchObject({
      syncState: { revision: null, conflict: false, remoteDeleted: true },
      autoSyncEnabled: false
    });
    first.unmount();

    const restartedTimers = autoSyncTimers();
    const restarted = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: localWorkbook,
        saveStatus: 'saved',
        autoSyncSchedulerOptions: restartedTimers.options
      })
    );
    await waitFor(() => expect(restarted.result.current.model.current.autoSyncEnabled).toBe(false));
    expect(restartedTimers.hasPending()).toBe(false);
    expect(host.invoke.mock.calls.filter(([command]) => command === 'uploadWorkbook')).toHaveLength(
      0
    );
    expect(host.stored()).toMatchObject({
      syncState: { remoteDeleted: true },
      autoSyncEnabled: false
    });
  });

  it.each([true, false])(
    'retains the newest save while restoring a revision, respecting autosave %s',
    async (autoSyncEnabled) => {
      const firstLoad = deferred();
      const timers = autoSyncTimers();
      const base = workbook();
      const host = durableCloudHarness({
        firstLoad,
        initialState: cloudState(4),
        handleCloudCommand(command) {
          if (command === 'uploadWorkbook')
            return { ok: true, metadata: { id: WORKBOOK_ID, revision: 5 }, state: cloudState(5) };
        }
      });
      const hook = renderHook(
        ({ local, sequence }) =>
          useCloudWorkbookController({
            cloud: host.cloud,
            workbook: local,
            localSaveSequence: sequence,
            saveStatus: 'saved',
            autoSyncSchedulerOptions: timers.options
          }),
        { initialProps: { local: base, sequence: 0 } }
      );
      await waitFor(() =>
        expect(host.invoke).toHaveBeenCalledWith('loadSyncState', expect.anything())
      );
      hook.rerender({ local: workbook('First edit'), sequence: 1 });
      const latest = workbook('Second edit');
      hook.rerender({ local: latest, sequence: 2 });
      expect(timers.hasPending()).toBe(false);
      await act(async () => {
        firstLoad.resolve({
          ok: true,
          status: 'loaded',
          envelope: durableEnvelope({ revision: 4, baseWorkbook: base, autoSyncEnabled })
        });
        await firstLoad.promise;
      });
      expect(timers.hasPending()).toBe(autoSyncEnabled);
      if (!autoSyncEnabled) {
        expect(host.invoke).not.toHaveBeenCalledWith('uploadWorkbook', expect.anything());
        return;
      }
      await act(async () => {
        timers.runLatest();
      });
      expect(host.invoke).toHaveBeenCalledWith('uploadWorkbook', {
        expectedRevision: 4,
        expectedUserId: ACCOUNT_ID,
        workbook: latest
      });
      expect(host.stored().syncState.baseRevision).toBe(5);
    }
  );

  it('never establishes a comparison base from a queued download, even at a newer revision', async () => {
    const base = workbook();
    const setWorkbook = vi.fn();
    const started = deferred();
    const host = durableCloudHarness({
      initialState: cloudState(2),
      initialEnvelope: durableEnvelope({ revision: 1, baseWorkbook: base }),
      handleCloudCommand(command) {
        if (command !== 'downloadWorkbook') return;
        started.resolve();
        return {
          ok: true,
          pending: true,
          metadata: { id: WORKBOOK_ID, revision: 2 },
          workbook: workbook('Queued'),
          state: {
            ...cloudState(2),
            pendingCount: 1,
            workbooks: [{ id: WORKBOOK_ID, revision: 2, pending: true }]
          }
        };
      }
    });
    const hook = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: base,
        saveStatus: 'saved',
        setWorkbook
      })
    );
    await waitFor(() => expect(hook.result.current.model.current.status).toBe('pending'));
    await started.promise;
    expect(setWorkbook).not.toHaveBeenCalled();
    expect(host.stored().syncState.baseRevision).toBe(1);
    expect(host.invoke).not.toHaveBeenCalledWith('uploadWorkbook', expect.anything());
  });

  it('backs off an offline download once and applies the next attempt without a push', async () => {
    vi.useFakeTimers();
    const base = workbook();
    const latest = workbook('Phone update');
    let attempts = 0;
    const saveWorkbook = vi.fn(async () => ({ ok: true }));
    const host = durableCloudHarness({
      initialState: cloudState(2),
      initialEnvelope: durableEnvelope({ revision: 1, baseWorkbook: base }),
      handleCloudCommand(command) {
        if (command !== 'downloadWorkbook') return;
        attempts += 1;
        if (attempts < 3)
          return {
            ok: false,
            code: 'cloud_unavailable',
            retryable: true,
            error: 'Service busy',
            ...(attempts === 1 ? { retryAfterSeconds: 30 } : {}),
            state: cloudState(2)
          };
        return {
          ok: true,
          metadata: { id: WORKBOOK_ID, revision: 2 },
          workbook: latest,
          state: cloudState(2)
        };
      }
    });
    const hook = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: base,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook: vi.fn()
      })
    );
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(attempts).toBe(1);
      await act(async () => {
        host.publish(cloudState(2));
        window.dispatchEvent(new Event('online'));
        await vi.advanceTimersByTimeAsync(29999);
      });
      expect(attempts).toBe(1);
      expect(hook.result.current.model.current.status).not.toBe('synced');
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(attempts).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(9999);
      });
      expect(attempts).toBe(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(attempts).toBe(3);
      expect(saveWorkbook).toHaveBeenCalledExactlyOnceWith(latest);
      expect(host.stored().syncState.baseRevision).toBe(2);
      expect(hook.result.current.model.current.status).toBe('synced');
    } finally {
      hook.unmount();
      vi.useRealTimers();
    }
  });

  it('checks again if a second phone edit arrives while the first is being saved locally', async () => {
    const base = workbook();
    const firstSave = deferred();
    let revision = 2;
    const host = durableCloudHarness({
      initialState: cloudState(2),
      initialEnvelope: durableEnvelope({ revision: 1, baseWorkbook: base }),
      handleCloudCommand(command) {
        if (command === 'downloadWorkbook')
          return {
            ok: true,
            workbook: workbook('Edit ' + revision),
            metadata: { id: WORKBOOK_ID, revision },
            state: cloudState(revision)
          };
      }
    });
    const saveWorkbook = vi
      .fn(async () => ({ ok: true }))
      .mockImplementationOnce(() => firstSave.promise);
    const setWorkbook = vi.fn((value) => value);
    const hook = renderHook(() =>
      useCloudWorkbookController({
        cloud: host.cloud,
        workbook: base,
        saveStatus: 'saved',
        saveWorkbook,
        setWorkbook
      })
    );
    await waitFor(() => expect(saveWorkbook).toHaveBeenCalledTimes(1));
    revision = 3;
    act(() => host.publish(cloudState(3)));
    expect(saveWorkbook).toHaveBeenCalledTimes(1);
    await act(async () => {
      firstSave.resolve({ ok: true });
      await firstSave.promise;
    });
    await waitFor(() => expect(saveWorkbook).toHaveBeenCalledTimes(2));
    expect(saveWorkbook).toHaveBeenLastCalledWith(workbook('Edit 3'));
    expect(hook.result.current.model.current.status).toBe('synced');
    expect(host.stored().syncState.baseRevision).toBe(3);
    expect(host.invoke).not.toHaveBeenCalledWith('uploadWorkbook', expect.anything());
  });
});
