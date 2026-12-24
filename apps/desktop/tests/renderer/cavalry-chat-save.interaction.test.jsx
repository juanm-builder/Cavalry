import React from 'react';
import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { makeMinimalWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { WorkbookProvider, useWorkbookSession } from '../../src/renderer/app/WorkbookProvider.jsx';
import { useSettingsWorkbookStorage } from '../../src/renderer/app/use-settings-workbook-storage.js';
import { runDesktopAction } from '../../src/renderer/features/assistant/cavalry-chat-desktop.js';

async function chatSave(fileResult, cacheResult) {
  const workbook = makeMinimalWorkbook();
  const ports = {
    workbookStorage: { save: async () => fileResult },
    browserCache: { save: async () => cacheResult }
  };
  const { result } = renderHook(
    () => {
      const { saveWorkbook } = useWorkbookSession();
      return useSettingsWorkbookStorage({
        workbookRef: { current: workbook },
        saveWorkbook,
        setSettingsViewState: () => {},
        reportError: () => {}
      });
    },
    {
      wrapper: ({ children }) => (
        <WorkbookProvider initialWorkbook={workbook} ports={ports}>
          {children}
        </WorkbookProvider>
      )
    }
  );
  let response;
  await act(async () => {
    response = await runDesktopAction(
      workbook,
      { operation: 'save' },
      { desktop: { storageIntent: result.current } }
    );
  });
  expect(JSON.stringify(response)).not.toContain('private.html');
  return response;
}

describe('Chat desktop save receipts', () => {
  it('reports a pending directory sync separately from an unwritten file', async () => {
    expect(
      await chatSave(
        { ok: false, fileSyncPending: true, fileName: 'private.html' },
        { ok: true, durable: true }
      )
    ).toMatchObject({
      ok: true,
      result: { status: 'saved_locally', fileSyncPending: true }
    });
  });
  it.each([{ ok: false }, { ok: true }, { ok: false, durable: true }])(
    'requires independently durable recovery while the linked file is still syncing',
    async (cache) => {
      expect(await chatSave({ ok: false, fileSyncPending: true }, cache)).toMatchObject({
        ok: false
      });
    }
  );
  it('only reports completion when the selected file was saved', async () => {
    expect(await chatSave({ ok: true, fileName: 'private.html' }, { ok: false })).toEqual({
      ok: true,
      result: { status: 'completed', operation: 'save' }
    });
  });
  it.each([
    { ok: false, error: 'Cannot update private.html' },
    { ok: false, needsFile: true }
  ])(
    'identifies a local-only recovery save when the workbook file is unavailable',
    async (fileResult) => {
      expect(await chatSave(fileResult, { ok: true, durable: true })).toMatchObject({
        ok: true,
        result: { status: 'saved_locally', fileUpdated: false }
      });
    }
  );
  it('never reports a browser cache fallback as a saved file', async () => {
    expect(
      await chatSave({ ok: false, error: 'Cannot update private.html' }, { ok: true })
    ).toMatchObject({
      ok: false,
      error: { code: 'save_uncertain' }
    });
  });
});
