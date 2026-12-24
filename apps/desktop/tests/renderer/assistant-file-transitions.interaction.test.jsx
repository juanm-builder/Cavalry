import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { makeMinimalWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { WorkbookProvider, useWorkbookSession } from '../../src/renderer/app/WorkbookProvider.jsx';
import {
  CommandExecutorProvider,
  useCommandExecutor
} from '../../src/renderer/app/CommandExecutor.jsx';

function renderSession({ failRecovery = false } = {}) {
  const original = { ...makeMinimalWorkbook(), id: 'ledger', name: 'Before' };
  const next = { ...makeMinimalWorkbook(), id: 'other', name: 'Other' };
  const held = Promise.withResolvers();
  const writes = [];
  const recovery = [];
  let quit;
  const open = vi.fn(async () => ({ status: 'loaded', workbook: next }));
  const ports = {
    lifecycle: {
      onBeforeExit(callback) {
        quit = callback;
        return () => {};
      }
    },
    workbookStorage: {
      open,
      openRecent: open,
      async save(workbook) {
        writes.push(workbook.name);
        if (writes.length === 1) return held.promise;
        return { ok: true };
      },
      saveAs: vi.fn(async () => ({ ok: true }))
    },
    browserCache: {
      async save(workbook) {
        recovery.push(workbook.name);
        return { ok: !failRecovery, durable: !failRecovery };
      }
    }
  };
  const { result } = renderHook(
    () => {
      const session = useWorkbookSession();
      const { executeCommandResult } = useCommandExecutor();
      return {
        ...session,
        commit: () =>
          session.commitAssistantWorkbook({
            currentWorkbook: original,
            result: { ok: true, workbook: { ...original, name: 'After' } },
            now: () => '2026-09-01T00:00:00.000Z',
            applyCommandResult: (committed) => executeCommandResult(committed, { markDirty: false })
          })
      };
    },
    {
      wrapper: ({ children }) => (
        <WorkbookProvider initialWorkbook={original} ports={ports}>
          <CommandExecutorProvider>{children}</CommandExecutorProvider>
        </WorkbookProvider>
      )
    }
  );
  return {
    result,
    original,
    held,
    writes,
    recovery,
    open,
    saveAs: ports.workbookStorage.saveAs,
    quit: () => quit()
  };
}

describe('file actions during an Assistant commit', () => {
  it.each([
    ['Save', ({ result }) => result.current.saveWorkbook()],
    ['settings Save', ({ result, original }) => result.current.saveWorkbook(original)],
    ['Save As', ({ result }) => result.current.saveWorkbookAs()],
    [
      'settings Save As',
      ({ result, original }) => result.current.saveWorkbookAs(original, 'copy.html')
    ],
    ['Open', ({ result }) => result.current.openWorkbook()],
    ['Open Recent', ({ result }) => result.current.openRecentWorkbook('recent')],
    ['Quit', ({ quit }) => quit()]
  ])('%s waits for the committed view and never saves the previous snapshot', async (name, run) => {
    const session = renderSession();
    const { result, held, writes, recovery, open, saveAs } = session;
    let commit;
    let action;
    await act(async () => {
      commit = result.current.commit();
    });
    expect(result.current.workbook.name).toBe('Before');
    expect(writes).toEqual(['After']);
    await act(async () => {
      action = run(session);
    });
    expect(open).not.toHaveBeenCalled();
    expect(saveAs).not.toHaveBeenCalled();
    const pending = { ok: false, fileSyncPending: true };
    await act(async () => {
      held.resolve(pending);
      await commit;
      await action;
    });
    expect(writes).toEqual(['After']);
    expect(recovery).not.toContain('Before');
    if (name.startsWith('Open')) {
      expect(open).toHaveBeenCalledOnce();
      expect(recovery).toEqual(['After', 'Other']);
      expect(result.current.workbook.name).toBe('Other');
    } else if (name.endsWith('As')) {
      expect(saveAs).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'After' }),
        name === 'Save As' ? 'After.html' : 'copy.html'
      );
      expect(recovery).toEqual(['After', 'After']);
    } else {
      await expect(action).resolves.toMatchObject({
        ok: true,
        durable: true,
        fileSyncPending: true
      });
      expect(result.current.workbook.name).toBe('After');
    }
  });

  it('protects an Assistant snapshot queued behind a previous write from coalescing with Open', async () => {
    const { result, held, writes, recovery } = renderSession();
    await act(async () => {
      const previous = result.current.saveWorkbook();
      const commit = result.current.commit();
      const open = result.current.openWorkbook();
      held.resolve({ ok: true });
      await Promise.all([previous, commit, open]);
    });
    expect(writes).toEqual(['Before', 'After']);
    expect(recovery).toEqual(['Before', 'After', 'Other']);
  });

  it('stops a waiting Open on verification failure and releases the guard for a retry', async () => {
    const { result, held, writes, open } = renderSession({ failRecovery: true });
    await act(async () => {
      const commit = result.current.commit();
      const opening = result.current.openWorkbook();
      held.resolve({ ok: false, fileSyncPending: true });
      await expect(commit).rejects.toThrow(/verify local recovery/);
      await expect(opening).resolves.toMatchObject({ status: 'error' });
    });
    expect(open).not.toHaveBeenCalled();
    expect(writes).toEqual(['After']);
    expect(result.current.workbook.name).toBe('Before');
    await act(async () => {
      await result.current.commit();
    });
    expect(result.current.workbook.name).toBe('After');
  });

  it('blocks a new Assistant write once switching files has begun', async () => {
    const { result, held, writes, recovery } = renderSession();
    await act(async () => {
      const opening = result.current.openRecentWorkbook('recent');
      await expect(result.current.commit()).rejects.toThrow(/workbook is changing/);
      held.resolve({ ok: true });
      await opening;
    });
    expect(writes).toEqual(['Before']);
    expect(recovery).toEqual(['Before', 'Other']);
  });
});
