import { getTauriGlobal } from './tauri-host-broker.js';

export function createTauriUpdateBridge({
  beforeExit = async () => {
    throw new Error('The workbook save guard is unavailable. Restart has been stopped.');
  },
  getTauri = getTauriGlobal,
  enabled = !import.meta.env.DEV
} = {}) {
  let state = !enabled
    ? { enabled: false, status: 'disabled', error: '', sequence: 0 }
    : { enabled: true, status: 'idle', error: '', sequence: 0 };
  let update = null;
  let pending = null;
  const listeners = new Set();

  function publish(patch) {
    state = { ...state, kind: '', error: '', ...patch, sequence: state.sequence + 1 };
    for (const listener of [...listeners]) listener({ ...state });
    return { ...state };
  }

  // The menu and sidebar share one native update handle, including its downloaded bytes.
  function run(action) {
    if (pending) {
      if (pending.action === action) return pending.promise;
      return Promise.resolve({ ok: false, busy: true, state: { ...state } });
    }
    if (
      state.status === 'installing' ||
      (action !== performRestart && (state.status === 'ready' || state.kind === 'install'))
    ) {
      return Promise.resolve({ ok: true, state: { ...state } });
    }
    const promise = Promise.resolve()
      .then(action)
      .finally(() => {
        pending = null;
      });
    pending = { action, promise };
    return promise;
  }

  async function checkForUpdates() {
    if (!state.enabled) return { ok: false, disabled: true, state: { ...state } };
    const previous = state;
    publish({ status: 'checking' });
    try {
      const updater = getTauri().updater;
      if (!(updater && typeof updater.check === 'function')) {
        throw new Error('The signed desktop updater is unavailable.');
      }
      update = await updater.check({ timeout: 30_000 });
      if (!update) return { ok: true, state: publish({ status: 'up-to-date', available: null }) };
      const available = {
        version: String(update.version || ''),
        currentVersion: String(update.currentVersion || ''),
        date: String(update.date || ''),
        body: String(update.body || '')
      };
      return { ok: true, available, state: publish({ status: 'available', available }) };
    } catch (error) {
      const text = error && error.message ? error.message : 'Unable to check for updates.';
      const next = update ? previous : { status: 'error', kind: 'check', error: text };
      return { ok: false, error: text, state: publish(next) };
    }
  }

  async function downloadUpdate() {
    if (!update) return { ok: false, error: 'Check for an update first.', state: { ...state } };
    let downloadedBytes = 0;
    let contentLength = 0;
    let listening = true;
    const progress = (event) => {
      if (!listening) return;
      const kind = String(event?.event || '').toLowerCase();
      if (kind === 'started') {
        const total = Number(event.data?.contentLength);
        contentLength = Number.isSafeInteger(total) && total > 0 ? total : 0;
      } else if (kind === 'progress') {
        const bytes = Number(event.data?.chunkLength);
        if (!(bytes > 0 && Number.isSafeInteger(bytes + downloadedBytes))) return;
        downloadedBytes += bytes;
      } else return;
      publish({ status: 'downloading', downloadedBytes, contentLength });
    };
    publish({ status: 'downloading', downloadedBytes, contentLength });
    try {
      if (typeof update.download === 'function') {
        await update.download(progress);
      } else if (typeof update.downloadAndInstall === 'function') {
        await beforeExit('update');
        await update.downloadAndInstall(progress);
        update.__cavalryInstalled = true;
      } else {
        throw new Error('This updater does not support downloads.');
      }
      return { ok: true, state: publish({ status: 'ready', downloadedBytes, contentLength }) };
    } catch (error) {
      const text = error && error.message ? error.message : 'Unable to download the update.';
      return {
        ok: false,
        error: text,
        state: publish({ status: 'error', kind: 'download', error: text })
      };
    } finally {
      listening = false;
    }
  }

  async function performRestart() {
    if (
      !update ||
      (state.status !== 'ready' &&
        state.kind !== 'install' &&
        (typeof update.download === 'function' || typeof update.downloadAndInstall === 'function'))
    ) {
      return { ok: false, error: 'No downloaded update is ready.', state: { ...state } };
    }
    const selectedUpdate = update;
    let saved = false;
    try {
      await beforeExit('update');
      saved = true;
      publish({ status: 'installing' });
      if (!selectedUpdate.__cavalryInstalled) {
        if (typeof selectedUpdate.install !== 'function') {
          throw new Error('This updater cannot install the downloaded update.');
        }
        await selectedUpdate.install();
        selectedUpdate.__cavalryInstalled = true;
      }
      // Installation can take time. Save again so edits made while it was running survive too.
      saved = false;
      await beforeExit('update');
      saved = true;
      await getTauri().core.invoke('relaunch_app');
      return { ok: true, state: { ...state } };
    } catch (error) {
      const text = error && error.message ? error.message : 'Unable to install the update.';
      return {
        ok: false,
        error: text,
        state: publish({
          status: saved ? 'error' : 'ready',
          kind: saved ? 'install' : '',
          error: text
        })
      };
    }
  }

  return Object.freeze({
    getState: async () => ({ ok: true, state: { ...state } }),
    checkForUpdates: () => run(checkForUpdates),
    downloadUpdate: () => run(downloadUpdate),
    restartAndInstall: () => run(performRestart),
    onStateChanged(callback) {
      if (typeof callback !== 'function') return () => {};
      listeners.add(callback);
      return () => listeners.delete(callback);
    }
  });
}
