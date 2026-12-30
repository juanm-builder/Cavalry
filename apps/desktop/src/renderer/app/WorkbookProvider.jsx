// Owns workbook hydration, immutable identity, save state, routes, overlays, warnings, and errors.

import React, {
  useCallback,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState
} from 'react';

import { createNullRendererPorts } from '../platform/ports.js';
import { commitAssistantCommandResultDurably } from './assistant-command-commit.js';
import {
  createWorkbookSessionState,
  hydrateWorkbookFromPorts,
  workbookSessionReducer
} from './workbook-session-reducer.js';
import { createLatestWorkbookSaveScheduler } from './workbook-save-scheduler.js';

const WorkbookContext = createContext(null);

function useFileTransition(activeRef, operation) {
  return useCallback(
    async (...args) => {
      activeRef.current += 1;
      try {
        return await operation(...args);
      } finally {
        activeRef.current -= 1;
      }
    },
    [activeRef, operation]
  );
}

function createSaveStatusTracker(initialStatus) {
  let status = initialStatus;
  return Object.freeze({
    get: () => status,
    set: (nextStatus) => {
      status = nextStatus;
    }
  });
}

export function WorkbookProvider({
  initialWorkbook = null,
  initialSaveStatus = 'idle',
  initialRouteId,
  ports,
  autoHydrate = false,
  children
}) {
  const resolvedPorts = useMemo(() => createNullRendererPorts(ports), [ports]);
  const [state, dispatch] = useReducer(
    workbookSessionReducer,
    { initialWorkbook, initialSaveStatus, initialRouteId, autoHydrate },
    createWorkbookSessionState
  );
  const currentWorkbookRef = useRef(state.workbook);
  const pendingAssistantCommit = useRef(null);
  const fileTransitions = useRef(0);
  const savedWorkbookSyncRef = useRef(null);
  const saveStatusTracker = useMemo(
    () => createSaveStatusTracker(initialSaveStatus),
    [initialSaveStatus]
  );
  const [recentWorkbooks, setRecentWorkbooks] = useState({
    status: 'loading',
    items: [],
    error: '',
    openingId: ''
  });

  useEffect(() => {
    currentWorkbookRef.current = state.workbook;
  }, [state.workbook]);

  useEffect(() => {
    saveStatusTracker.set(state.save.status);
  }, [saveStatusTracker, state.save.status]);

  const applyHydrationResult = useCallback((result) => {
    if (result && result.status === 'loaded') {
      currentWorkbookRef.current = result.workbook;
      dispatch({
        type: 'hydration/succeeded',
        workbook: result.workbook,
        source: result.source,
        syncHandoff: result.syncHandoff,
        warnings: result.warnings,
        lastSavedAt: result.file && result.file.savedAt
      });
      return;
    }
    if (result && result.status === 'error') {
      dispatch({
        type: 'hydration/failed',
        source: result.source,
        error: {
          code: 'workbook.load_failed',
          message: result.error || 'Workbook could not be loaded.'
        }
      });
      return;
    }
    dispatch({ type: 'hydration/empty', source: result && result.source });
  }, []);

  useEffect(() => {
    if (!autoHydrate) return undefined;
    let cancelled = false;
    dispatch({ type: 'hydration/started' });
    hydrateWorkbookFromPorts(resolvedPorts)
      .then((result) => {
        if (cancelled) return;
        applyHydrationResult(result);
      })
      .catch((error) => {
        if (!cancelled) {
          dispatch({
            type: 'hydration/failed',
            error: {
              code: 'workbook.load_failed',
              message: error && error.message ? error.message : String(error)
            }
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [applyHydrationResult, autoHydrate, resolvedPorts]);

  // The startup error screen needs to re-run hydration itself; opening a file picker is a different
  // action and cannot recover a workbook that failed to load on its own.
  const retryHydration = useCallback(async () => {
    dispatch({ type: 'hydration/started' });
    try {
      applyHydrationResult(await hydrateWorkbookFromPorts(resolvedPorts));
    } catch (error) {
      dispatch({
        type: 'hydration/failed',
        error: {
          code: 'workbook.load_failed',
          message: error && error.message ? error.message : String(error)
        }
      });
    }
  }, [applyHydrationResult, resolvedPorts]);

  const setWorkbook = useCallback(
    (workbook, options = {}) => {
      // Keep this setter stable. The upload scheduler must outlive the render
      // that replaces the open workbook with a just-merged copy.
      const nextWorkbook =
        workbook === currentWorkbookRef.current && workbook
          ? typeof structuredClone === 'function'
            ? structuredClone(workbook)
            : JSON.parse(JSON.stringify(workbook))
          : workbook;
      currentWorkbookRef.current = nextWorkbook;
      // A native close event can arrive in the same turn as the edit,
      // before the reducer and the status effect have run.
      if (options.saveStatus) saveStatusTracker.set(options.saveStatus);
      else if (options.markDirty !== false) saveStatusTracker.set('dirty');
      dispatch({ type: 'workbook/replaced', workbook: nextWorkbook, ...options });
      return nextWorkbook;
    },
    [saveStatusTracker]
  );
  const setSaveStatus = useCallback((status, error = '') => {
    if (status === 'saving') dispatch({ type: 'save/started' });
    else if (status === 'saved') dispatch({ type: 'save/succeeded' });
    else if (status === 'cache') dispatch({ type: 'save/cached' });
    else if (status === 'error') dispatch({ type: 'save/failed', error: { message: error } });
  }, []);

  const refreshRecentWorkbooks = useCallback(
    async ({ quiet = false } = {}) => {
      if (!quiet) {
        setRecentWorkbooks((current) => ({ ...current, status: 'loading', error: '' }));
      }
      try {
        const result = await resolvedPorts.workbookStorage.listRecent();
        const items = Array.isArray(result && result.workbooks) ? result.workbooks : [];
        setRecentWorkbooks((current) => ({
          ...current,
          status: 'ready',
          items,
          error:
            result && result.ok === false && !result.unavailable
              ? result.error || ''
              : quiet
                ? current.error
                : ''
        }));
        return result;
      } catch (error) {
        const message =
          error && error.message ? error.message : 'Recent workbooks could not be loaded.';
        setRecentWorkbooks((current) => ({
          ...current,
          status: 'ready',
          items: [],
          error: message
        }));
        return { ok: false, workbooks: [], error: message };
      }
    },
    [resolvedPorts]
  );

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (!cancelled) void refreshRecentWorkbooks({ quiet: true });
    });
    return () => {
      cancelled = true;
    };
  }, [refreshRecentWorkbooks]);

  // A second edit can arrive while the first write is in flight. Resolve the
  // original caller's promise, but never give the next edit that save receipt.
  const beginSave = useCallback(() => {
    const activeWorkbook = currentWorkbookRef.current;
    const previousStatus = saveStatusTracker.get();
    saveStatusTracker.set('saving');
    dispatch({ type: 'save/started' });
    return {
      previousStatus,
      finish(status, action) {
        if (currentWorkbookRef.current !== activeWorkbook) return;
        saveStatusTracker.set(status);
        dispatch(action);
      }
    };
  }, [saveStatusTracker]);

  const saveRecovery = useCallback(
    (workbook, previousStatus) => {
      const changed =
        ['dirty', 'saving', 'error'].includes(previousStatus) ||
        pendingAssistantCommit.current?.candidate === workbook;
      const handoff = changed ? savedWorkbookSyncRef.current?.capture(workbook) : 'retain';
      return resolvedPorts.browserCache.save(workbook, handoff);
    },
    [resolvedPorts]
  );

  const performWorkbookSave = useCallback(
    async (workbook) => {
      if (!workbook) return { ok: false, error: 'Workbook is required.' };
      const { finish, previousStatus } = beginSave();
      const savedAt = resolvedPorts.clock.now();
      try {
        const [cacheAttempt, storageAttempt] = await Promise.allSettled([
          saveRecovery(workbook, previousStatus),
          resolvedPorts.workbookStorage.save(workbook)
        ]);
        const cacheResult =
          cacheAttempt.status === 'fulfilled'
            ? cacheAttempt.value
            : { ok: false, error: cacheAttempt.reason?.message || String(cacheAttempt.reason) };
        const storageResult =
          storageAttempt.status === 'fulfilled'
            ? storageAttempt.value
            : { ok: false, error: storageAttempt.reason?.message || String(storageAttempt.reason) };
        if (storageResult?.fileSyncPending && !(cacheResult?.ok && cacheResult.durable)) {
          throw new Error(
            'The linked file sync is pending and Cavalry could not verify local recovery.'
          );
        }
        if ((storageResult && storageResult.ok) || (cacheResult?.ok && cacheResult.durable)) {
          finish('saved', {
            type: 'save/succeeded',
            cleanSave:
              previousStatus === 'saved' && pendingAssistantCommit.current?.candidate !== workbook,
            savedAt: storageResult?.savedAt || cacheResult?.savedAt || savedAt
          });
          if (storageResult?.error && !storageResult.needsFile && cacheResult?.durable) {
            dispatch({
              type: 'error/reported',
              error: {
                code: 'workbook.export_failed',
                message: `Saved on this Mac, but the linked file could not be updated: ${storageResult.error}`
              }
            });
          }
          void refreshRecentWorkbooks({ quiet: true });
        } else if (cacheResult && cacheResult.ok) {
          finish('cache', { type: 'save/cached', savedAt });
        } else {
          throw new Error(
            storageResult && storageResult.error
              ? storageResult.error
              : cacheResult && cacheResult.error
                ? cacheResult.error
                : 'Workbook could not be saved.'
          );
        }
        resolvedPorts.companion.publish({ workbook }).catch(() => {});
        if (storageResult?.fileSyncPending) {
          return {
            ok: true,
            durable: true,
            fileSyncPending: true,
            savedAt: cacheResult.savedAt || savedAt
          };
        }
        return storageResult && storageResult.ok
          ? storageResult
          : cacheResult?.durable
            ? { ...cacheResult, fileUpdated: false }
            : { ok: true, cached: true, savedAt };
      } catch (error) {
        finish('error', {
          type: 'save/failed',
          error: {
            code: 'workbook.save_failed',
            message: error && error.message ? error.message : String(error)
          }
        });
        return { ok: false, error: error && error.message ? error.message : String(error) };
      }
    },
    [beginSave, refreshRecentWorkbooks, resolvedPorts, saveRecovery]
  );
  const performWorkbookSaveAs = useCallback(
    async (workbook, suggestedName) => {
      const { finish, previousStatus } = beginSave();
      try {
        const result = await resolvedPorts.workbookStorage.saveAs(workbook, suggestedName);
        if (result && result.ok) {
          await saveRecovery(workbook, previousStatus).catch(() => {});
          void refreshRecentWorkbooks({ quiet: true });
          finish('saved', {
            type: 'save/succeeded',
            savedAt: result.savedAt || resolvedPorts.clock.now()
          });
        } else if (result && result.canceled) {
          finish(previousStatus, { type: 'save/cancelled', status: previousStatus });
        } else {
          throw new Error(result && result.error ? result.error : 'Workbook could not be saved.');
        }
        return result;
      } catch (error) {
        const message = error && error.message ? error.message : String(error);
        finish('error', { type: 'save/failed', error: { code: 'workbook.save_failed', message } });
        return { ok: false, error: message };
      }
    },
    [beginSave, refreshRecentWorkbooks, resolvedPorts, saveRecovery]
  );
  const saveScheduler = useMemo(() => {
    // Bind the writer on the first save. It reads the active workbook and
    // iCloud session only from local save events, never during rendering.
    let scheduler;
    return {
      enqueue(workbook, options) {
        scheduler ??= createLatestWorkbookSaveScheduler({ performSave: performWorkbookSave });
        return scheduler.enqueue(workbook, options);
      },
      flush() {
        return scheduler ? scheduler.flush() : Promise.resolve({ ok: true, idle: true });
      }
    };
  }, [performWorkbookSave]);
  // The Assistant persists a candidate before applying it to the view. File actions
  // must wait for both steps, or they can queue the old snapshot over the new one.
  const commitAssistantWorkbook = useCallback(
    async (options) => {
      const base = options.currentWorkbook;
      if (
        fileTransitions.current ||
        pendingAssistantCommit.current ||
        base !== currentWorkbookRef.current
      ) {
        throw new Error('The workbook is changing. Check the current workbook and retry.');
      }
      const pending = { base };
      pending.commit = commitAssistantCommandResultDurably({
        ...options,
        saveWorkbook(candidate) {
          pending.candidate = candidate;
          pending.saved = saveScheduler.enqueue(candidate);
          return pending.saved;
        }
      });
      pendingAssistantCommit.current = pending;
      try {
        return await pending.commit;
      } finally {
        pendingAssistantCommit.current = null;
      }
    },
    [saveScheduler]
  );
  const enqueueWorkbookSave = useCallback(
    async (workbook, options) => {
      if (!workbook) return { ok: false, error: 'Workbook is required.' };
      const pending = pendingAssistantCommit.current;
      if (pending && (pending.base === workbook || pending.candidate === workbook)) {
        try {
          await pending.commit;
        } catch {
          return { ok: false, error: 'The pending workbook change could not be verified.' };
        }
        workbook = currentWorkbookRef.current;
        if (!workbook || workbook.id !== pending.base.id) {
          return { ok: false, error: 'The current workbook changed. Retry the save.' };
        }
        // A matching Save can share the verified write. Save As still needs its picker.
        if (workbook === pending.candidate && !options?.perform) return pending.saved;
      }
      return saveScheduler.enqueue(workbook, options);
    },
    [saveScheduler]
  );
  const saveWorkbook = useCallback(
    (workbook = currentWorkbookRef.current) => enqueueWorkbookSave(workbook),
    [enqueueWorkbookSave]
  );
  const scheduleWorkbookSave = useCallback(
    (workbook = currentWorkbookRef.current) => enqueueWorkbookSave(workbook, { automatic: true }),
    [enqueueWorkbookSave]
  );
  const requestSaveAs = useCallback(
    (workbook = currentWorkbookRef.current, suggestedName) =>
      enqueueWorkbookSave(workbook, {
        perform: async (latestWorkbook, { hasAutomatic }) => {
          const name = suggestedName ?? `${latestWorkbook.name || 'cavalry-workbook'}.html`;
          const result = await performWorkbookSaveAs(latestWorkbook, name);
          if (hasAutomatic && (!result || result.ok === false)) {
            await performWorkbookSave(latestWorkbook);
          }
          return result;
        }
      }),
    [enqueueWorkbookSave, performWorkbookSave, performWorkbookSaveAs]
  );
  const saveWorkbookAs = useFileTransition(fileTransitions, requestSaveAs);

  const saveBeforeExit = useCallback(async () => {
    if (['idle', 'loading'].includes(state.hydration.status)) {
      return {
        ok: false,
        error: 'Wait for your workbook to finish opening before closing Cavalry.'
      };
    }
    // Save locally first. The native iCloud queue gets a bounded opportunity
    // to take the same snapshot, even when the user quits during debounce.
    const pending = pendingAssistantCommit.current;
    let changed = !!pending || ['dirty', 'saving', 'error'].includes(saveStatusTracker.get());
    let result = pending ? await saveWorkbook(pending.base) : await saveScheduler.flush();
    if (pending && !result?.ok) return result;
    let workbook = currentWorkbookRef.current;
    // The updater checks twice, before installation and again at restart.
    // A clean, durable view may be waiting for a newer iCloud record. Do not
    // promote it to the newest recovery copy or rewrite the linked file.
    if (workbook && !changed && result?.ok && saveStatusTracker.get() === 'saved') {
      await savedWorkbookSyncRef.current?.flush(workbook, false);
      if (workbook === currentWorkbookRef.current && saveStatusTracker.get() === 'saved') {
        return { ok: true, unchanged: true };
      }
      workbook = currentWorkbookRef.current;
      changed = true;
    }
    while (workbook) {
      if (pending?.candidate !== workbook) result = await saveWorkbook(workbook);
      if (!result?.ok) return result || { ok: false, error: 'The workbook could not be saved.' };
      if (!result.cached && workbook === currentWorkbookRef.current) {
        await savedWorkbookSyncRef.current?.flush(workbook, changed);
      }
      if (workbook === currentWorkbookRef.current) break;
      changed = true;
      workbook = currentWorkbookRef.current;
    }
    return result;
  }, [saveScheduler, saveStatusTracker, saveWorkbook, state.hydration.status]);
  const beforeExit = useFileTransition(fileTransitions, saveBeforeExit);
  useEffect(() => resolvedPorts.lifecycle.onBeforeExit(beforeExit), [beforeExit, resolvedPorts]);

  useEffect(() => {
    const flushPendingSave = () => {
      void saveScheduler.flush().catch(() => {});
    };
    const flushWhenHidden = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flushPendingSave();
      }
    };
    const browserWindow = typeof window === 'undefined' ? null : window;
    const browserDocument = typeof document === 'undefined' ? null : document;
    browserWindow?.addEventListener('pagehide', flushPendingSave);
    browserWindow?.addEventListener('beforeunload', flushPendingSave);
    browserDocument?.addEventListener('visibilitychange', flushWhenHidden);
    return () => {
      browserWindow?.removeEventListener('pagehide', flushPendingSave);
      browserWindow?.removeEventListener('beforeunload', flushPendingSave);
      browserDocument?.removeEventListener('visibilitychange', flushWhenHidden);
      flushPendingSave();
    };
  }, [saveScheduler]);

  const applyOpenedWorkbook = useCallback(
    async (result) => {
      try {
        const saved = await resolvedPorts.browserCache.save(result.workbook);
        if (saved?.ok === false && !saved.unavailable) {
          throw new Error(
            saved.error || 'The opened workbook could not be saved to local recovery.'
          );
        }
      } catch (error) {
        // The picker already selected a new file. Do not leave it linked to the
        // old in-memory workbook when accepting the new copy fails.
        await resolvedPorts.workbookStorage.forget();
        throw error;
      }
      applyHydrationResult(result);
      resolvedPorts.companion
        .publish({ workbook: result.workbook, reason: 'workbook_opened' })
        .catch(() => {});
    },
    [applyHydrationResult, resolvedPorts]
  );

  const requestOpen = useCallback(async () => {
    if (currentWorkbookRef.current) {
      const saved = await saveWorkbook(currentWorkbookRef.current);
      if (!saved?.ok)
        return {
          status: 'error',
          error: saved?.error || 'Save the current workbook before opening another.'
        };
    }
    const result = await resolvedPorts.workbookStorage.open();
    if (result && result.status === 'canceled') return result;
    if (result && result.status === 'loaded') {
      try {
        await applyOpenedWorkbook(result);
      } catch (error) {
        const message = error.message || 'The selected workbook could not be saved locally.';
        dispatch({ type: 'error/reported', error: { code: 'workbook.open_failed', message } });
        return { status: 'error', error: message };
      }
      void refreshRecentWorkbooks({ quiet: true });
      return result;
    }
    // Every remaining status is a failure the person needs to see. Falling through silently leaves
    // the startup error screen unchanged, which reads as a button that does nothing.
    const message =
      (result && result.error) ||
      (result && result.status === 'unavailable'
        ? 'The Cavalry desktop host is unavailable, so the file picker could not open.'
        : result && result.status === 'missing'
          ? 'That workbook file could not be found.'
          : 'The selected workbook could not be opened.');
    if (currentWorkbookRef.current) {
      dispatch({
        type: 'error/reported',
        error: { code: 'workbook.open_failed', message }
      });
    } else {
      applyHydrationResult({ status: 'error', source: 'native', error: message });
    }
    return result;
  }, [
    applyHydrationResult,
    applyOpenedWorkbook,
    refreshRecentWorkbooks,
    resolvedPorts,
    saveWorkbook
  ]);

  const openWorkbook = useFileTransition(fileTransitions, requestOpen);

  const requestOpenRecent = useCallback(
    async (id) => {
      const recentId = String(id || '');
      if (!recentId || recentWorkbooks.openingId) {
        return { status: 'error', error: 'Choose a recent workbook to open.' };
      }
      setRecentWorkbooks((current) => ({ ...current, openingId: recentId, error: '' }));
      try {
        if (currentWorkbookRef.current) {
          const saved = await saveWorkbook(currentWorkbookRef.current);
          if (!saved?.ok)
            throw new Error(saved?.error || 'Save the current workbook before opening another.');
        }
        const result = await resolvedPorts.workbookStorage.openRecent(recentId);
        if (result && result.status === 'loaded') {
          await applyOpenedWorkbook(result);
        } else if (result && !['canceled', 'unavailable'].includes(result.status)) {
          setRecentWorkbooks((current) => ({
            ...current,
            error: result.error || 'The recent workbook could not be opened.'
          }));
        }
        await refreshRecentWorkbooks({ quiet: true });
        return result;
      } catch (error) {
        const message =
          error && error.message ? error.message : 'The recent workbook could not be opened.';
        setRecentWorkbooks((current) => ({ ...current, error: message }));
        await refreshRecentWorkbooks({ quiet: true });
        return { status: 'error', error: message };
      } finally {
        setRecentWorkbooks((current) => ({ ...current, openingId: '' }));
      }
    },
    [
      applyOpenedWorkbook,
      recentWorkbooks.openingId,
      refreshRecentWorkbooks,
      resolvedPorts,
      saveWorkbook
    ]
  );

  const openRecentWorkbook = useFileTransition(fileTransitions, requestOpenRecent);

  useEffect(
    () =>
      resolvedPorts.workbookStorage.subscribe((command) => {
        const type = typeof command === 'string' ? command : command && command.type;
        if (type === 'open-workbook') openWorkbook();
        else if (type === 'save-workbook') saveWorkbook();
        else if (type === 'save-workbook-as') saveWorkbookAs();
        else if (type === 'open-settings')
          dispatch({ type: 'route/navigated', routeId: 'settings' });
        else if (type === 'new-transaction') {
          dispatch({ type: 'route/navigated', routeId: 'ledger' });
          dispatch({
            type: 'overlay/opened',
            overlay: { id: 'transaction-composer', type: 'transaction-composer', model: {} }
          });
        } else if (type === 'open-draft-group') {
          dispatch({ type: 'route/navigated', routeId: 'dashboard' });
          dispatch({
            type: 'overlay/opened',
            overlay: {
              id: 'draft-group-selection',
              type: 'draft-group-selection',
              model: { draftGroupId: command.draftGroupId || '' }
            }
          });
        } else if (type === 'open-checkpoint') {
          dispatch({ type: 'route/navigated', routeId: 'dashboard' });
          dispatch({
            type: 'overlay/opened',
            overlay: {
              id: 'checkpoint-selection',
              type: 'checkpoint-selection',
              model: { checkpointId: command.checkpointId || '' }
            }
          });
        }
      }),
    [openWorkbook, resolvedPorts, saveWorkbook, saveWorkbookAs]
  );

  useEffect(
    () =>
      resolvedPorts.companion.subscribe((payload) => {
        if (payload && payload.workbook && typeof payload.workbook === 'object') {
          dispatch({
            type: 'workbook/replaced',
            workbook: payload.workbook,
            source: 'companion',
            markDirty: false
          });
          resolvedPorts.browserCache.save(payload.workbook).catch(() => {});
        }
      }),
    [resolvedPorts]
  );
  const value = useMemo(
    () => ({
      state,
      workbook: state.workbook,
      setWorkbook,
      saveStatus: state.save.status,
      setSaveStatus,
      commitAssistantWorkbook,
      savedWorkbookSyncRef,
      saveWorkbook,
      scheduleWorkbookSave,
      saveWorkbookAs,
      openWorkbook,
      openRecentWorkbook,
      recentWorkbooks,
      refreshRecentWorkbooks,
      retryHydration,
      dispatch,
      ports: resolvedPorts,
      navigate: (routeId) => dispatch({ type: 'route/navigated', routeId }),
      openOverlay: (overlay) => dispatch({ type: 'overlay/opened', overlay }),
      closeOverlay: (id) => dispatch({ type: 'overlay/closed', id })
    }),
    [
      commitAssistantWorkbook,
      openRecentWorkbook,
      openWorkbook,
      recentWorkbooks,
      refreshRecentWorkbooks,
      resolvedPorts,
      retryHydration,
      saveWorkbook,
      scheduleWorkbookSave,
      saveWorkbookAs,
      setSaveStatus,
      setWorkbook,
      state
    ]
  );

  return <WorkbookContext.Provider value={value}>{children}</WorkbookContext.Provider>;
}

export function useWorkbookSession() {
  const context = useContext(WorkbookContext);
  if (!context) {
    throw new Error('useWorkbookSession must be used inside WorkbookProvider.');
  }
  return context;
}
