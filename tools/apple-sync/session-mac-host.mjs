// Exercise the actual account router, background refresh and renderer IPC.
// The only storage is in memory. Native requests go to the scratch Swift
// relay, and there is no browser sign-in or production installation.
import assert from 'node:assert/strict';
import host from '../../apps/desktop/src/host/cloud-controller.cjs';
import account from '../../apps/desktop/src/host/cloudkit-account-router.cjs';

export function isolatedMacHost(request, subscribers) {
  const handlers = new Map();
  const settings = new Map();
  const window = {
    webContents: {
      send(channel, state) {
        assert.equal(channel, host.CLOUD_IPC_CHANNELS.stateChanged);
        for (const subscriber of subscribers) subscriber({ state });
      }
    }
  };
  const cloudKit = account.createCloudKitAccountRouter({
    config: { apiToken: '' },
    storage: {
      read: async (key) => structuredClone(settings.get(key) ?? null),
      write: async (key, value) => settings.set(key, structuredClone(value)),
      remove: async (key) => settings.delete(key)
    },
    native: { request }
  });
  const service = host.createCloudController({
    cloudKit,
    BrowserWindow: { getAllWindows: () => [window] },
    assertTrustedSender: (event) => assert.equal(event.sender, window.webContents),
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) }
  });
  service.registerHandlers();
  return {
    initialize: () => service.initialize(),
    dispose: () => service.dispose(),
    invoke(command, payload) {
      const handler = handlers.get(host.CLOUD_IPC_CHANNELS[command]);
      assert.ok(handler, 'Unregistered Mac command ' + command);
      return handler({ sender: window.webContents }, payload);
    }
  };
}
