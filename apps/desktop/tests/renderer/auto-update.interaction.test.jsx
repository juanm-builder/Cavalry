import React from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { normalizeAutoUpdateState, useAutoUpdate } from '../../src/renderer/app/use-auto-update.js';

import { createDesktopRendererPorts } from '../../src/renderer/platform/desktop-ports.js';
import { createTauriUpdateBridge } from '../../src/renderer/platform/tauri-updates.js';
import {
  SidebarUpdateProgress,
  SidebarUpdateStatus
} from '../../src/renderer/shell/SidebarUpdateStatus.jsx';

function UpdateSidebar({ updates }) {
  const update = useAutoUpdate(updates);
  return (
    <>
      <SidebarUpdateStatus update={update} />
      <SidebarUpdateProgress update={update} />
    </>
  );
}

describe('renderer auto update state', () => {
  it('normalizes public progress without carrying arbitrary updater details', () => {
    expect(
      normalizeAutoUpdateState({
        enabled: true,
        status: 'downloading',
        availableVersion: ' 1.0.19 ',
        progress: { percent: 104.7 },
        sequence: 8,
        files: ['/private/update.zip'],
        error: { message: 'socket details' }
      })
    ).toEqual({
      enabled: true,
      status: 'downloading',
      version: '1.0.19',
      percent: 100,
      kind: '',
      sequence: 8
    });
  });

  it('only carries bounded text for the version being offered', () => {
    const offered = { status: 'available', availableVersion: '2.3.0' };
    const description = (available) =>
      normalizeAutoUpdateState({ ...offered, available }).description;
    expect(description({ version: '2.2.9', body: 'Stale' })).toBeUndefined();
    expect(description({ version: '2.3.0', body: { error: 'Offline' } })).toBeUndefined();
    expect(description({ version: '2.3.0', body: ' '.repeat(20) })).toBeUndefined();
    expect(description({ version: '2.3.0', body: 'a'.repeat(800) })).toHaveLength(512);
  });

  it('subscribes before loading state and rejects an older snapshot', async () => {
    let listener;
    let resolveSnapshot;
    const dispose = vi.fn();
    const snapshot = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    const updates = {
      invoke: vi.fn((command) =>
        command === 'getState' ? snapshot : Promise.resolve({ ok: true })
      ),
      subscribe: vi.fn((callback) => {
        listener = callback;
        return dispose;
      })
    };
    const { result, unmount } = renderHook(() => useAutoUpdate(updates));

    expect(updates.subscribe).toHaveBeenCalledOnce();
    act(() => {
      listener({ enabled: true, status: 'ready', version: '1.0.19', sequence: 2 });
    });
    expect(result.current.state.status).toBe('ready');

    await act(async () => {
      resolveSnapshot({
        ok: true,
        state: { enabled: true, status: 'available', version: '1.0.18', sequence: 1 }
      });
      await snapshot;
    });
    expect(result.current.state).toMatchObject({ status: 'ready', version: '1.0.19', sequence: 2 });

    unmount();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it('maps renderer actions to the updater port and applies returned state', async () => {
    const updates = {
      invoke: vi.fn(async (command) => {
        if (command === 'getState') return { enabled: true, status: 'idle' };
        if (command === 'downloadUpdate') {
          return {
            ok: true,
            state: { enabled: true, status: 'downloading', percent: 3, sequence: 2 }
          };
        }
        return { ok: true };
      }),
      subscribe: () => () => {}
    };
    const { result } = renderHook(() => useAutoUpdate(updates));
    await waitFor(() => expect(result.current.state.status).toBe('idle'));

    await act(async () => {
      await result.current.checkForUpdates();
      await result.current.downloadUpdate();
      await result.current.restartAndInstall();
    });

    expect(updates.invoke.mock.calls.map(([command]) => command)).toEqual([
      'getState',
      'checkForUpdates',
      'downloadUpdate',
      'restartAndInstall'
    ]);
    expect(result.current.state).toMatchObject({ status: 'downloading', percent: 3 });
  });
});

describe('native update bridge through the desktop renderer', () => {
  it.each([
    [30, 80, 38],
    [95, 80, 100],
    [-5, 80, 0],
    [10, 0, null],
    [10, undefined, null],
    [10, Infinity, null],
    [NaN, 80, null]
  ])('converts %s of %s bytes to %s percent', (downloadedBytes, contentLength, percent) => {
    expect(
      normalizeAutoUpdateState({ status: 'downloading', downloadedBytes, contentLength }).percent
    ).toBe(percent);
  });

  it('keeps the selected update through interruption, retry, installation and relaunch', async () => {
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    const installation = Promise.withResolvers();
    const download = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const install = vi.fn(() => installation.promise);
    const check = vi.fn(async () => ({
      version: '2.3.0',
      body: '  Review a payment\n before adding another. ',
      download,
      install
    }));
    const invoke = vi.fn(async () => {});
    const beforeExit = vi.fn(async () => {});
    const bridge = createTauriUpdateBridge({
      enabled: true,
      beforeExit,
      getTauri: () => ({ updater: { check }, core: { invoke } })
    });
    const ports = createDesktopRendererPorts({ updates: bridge });
    render(<UpdateSidebar updates={ports.updates} />);
    await act(async () => {
      const checking = bridge.checkForUpdates();
      expect(bridge.checkForUpdates()).toBe(checking);
      await checking;
    });
    const action = screen.getByRole('button', { name: 'Download Cavalry update 2.3.0' });
    const summary = 'Review a payment before adding another.';
    expect(action.getAttribute('aria-description')).toBe(summary);
    expect(action.title).toBe(`Download Cavalry update 2.3.0\n\n${summary}`);
    await act(async () => {
      fireEvent.click(action);
      fireEvent.click(action);
      await bridge.checkForUpdates();
      expect((await bridge.restartAndInstall()).ok).toBe(false);
    });
    expect(download).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    const events = download.mock.calls[0][0];
    act(() => {
      events({ event: 'Started', data: { contentLength: 200 } });
      events({ event: 'Progress', data: { chunkLength: 60 } });
      events({ event: 'Progress', data: { chunkLength: 40 } });
      events({ event: 'Progress', data: { chunkLength: -10 } });
    });
    const progress = screen.getByRole('progressbar', { name: 'Downloading Cavalry update 2.3.0' });
    expect(progress.getAttribute('aria-valuenow')).toBe('50');
    expect(screen.getByText('50%')).toBeTruthy();
    await act(async () => first.reject(new Error('Lost connection.')));
    expect(install).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Retry downloading Cavalry update 2.3.0' })
      );
    });
    expect(download).toHaveBeenCalledTimes(2);
    const retry = download.mock.calls[1][0];
    act(() => {
      retry({ event: 'Started', data: {} });
      retry({ event: 'Progress', data: { chunkLength: 50 } });
      events({ event: 'Progress', data: { chunkLength: 50 } });
    });
    const unknown = screen.getByRole('progressbar', { name: 'Downloading Cavalry update 2.3.0' });
    expect(unknown.hasAttribute('value')).toBe(false);
    expect(unknown.hasAttribute('aria-valuenow')).toBe(false);
    expect(screen.queryByText(/\d+%/)).toBeNull();
    await act(async () => second.resolve());
    await act(async () => {
      await bridge.checkForUpdates();
      await bridge.downloadUpdate();
      retry({ event: 'Progress', data: { chunkLength: 50 } });
    });
    expect(download).toHaveBeenCalledTimes(2);
    await act(async () => {
      fireEvent.click(
        screen.getByRole('button', { name: 'Restart Cavalry to install update 2.3.0' })
      );
      await bridge.checkForUpdates();
    });
    expect(
      screen.getByRole('progressbar', { name: 'Installing Cavalry update 2.3.0' })
    ).toBeTruthy();
    expect(check).toHaveBeenCalledOnce();
    expect(install).toHaveBeenCalledOnce();
    expect(invoke).not.toHaveBeenCalled();
    await act(async () => installation.resolve());
    expect(beforeExit).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenCalledWith('relaunch_app');
  });
});
