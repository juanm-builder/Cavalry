// Loaded only by the isolated two-client integration check. The monitors
// observe published state and invoke the same commands as the UI.
import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CloudAuthProvider } from 'phone/application/session/CloudAuthProvider';
import { WorkspaceProvider, useWorkspace } from 'phone/application/session/WorkspaceProvider';
import {
  WorkbookProvider,
  useWorkbookSession
} from '../../apps/desktop/src/renderer/app/WorkbookProvider.jsx';
import { useCloudWorkbookController } from '../../apps/desktop/src/renderer/app/use-cloud-workbook-controller.js';

export { localWorkbookRepository } from 'phone/platform/storage/LocalWorkbookRepository';
export {
  writeCloudWorkbookSyncState,
  writeCloudWorkbookAutoSyncPreference,
  readCloudWorkbookSyncState
} from '../../apps/desktop/src/renderer/app/cloud-workbook-sync-state.js';
export {
  closeDatabase,
  installTransport,
  lifecycle,
  notifyPhone,
  reachability
} from './session-platform.mjs';

function PhoneMonitor({ publish }) {
  const phone = useWorkspace();
  useLayoutEffect(() => {
    publish(phone);
  });
  return null;
}

function MacMonitor({ syncStorage, publish }) {
  const app = useWorkbookSession();
  const sync = useCloudWorkbookController({
    cloud: app.ports.cloud,
    browserCache: app.ports.browserCache,
    workbookStorage: app.ports.workbookStorage,
    workbook: app.workbook,
    saveStatus: app.state.save.status,
    localSaveSequence: app.state.save.localSaveSequence,
    localSaveWasClean: app.state.save.localSaveWasClean,
    recoveryHandoff: app.state.hydration.syncHandoff,
    savedWorkbookSyncRef: app.savedWorkbookSyncRef,
    saveWorkbook: app.saveWorkbook,
    setWorkbook: app.setWorkbook,
    navigate: app.navigate,
    syncStorage
  });
  useLayoutEffect(() => {
    publish({ ...app, sync: sync.model, executeSync: sync.execute });
  });
  return null;
}

function mount(children) {
  const root = createRoot(document.createElement('div'), {
    onUncaughtError(error) {
      throw error;
    }
  });
  root.render(children);
  return () => root.unmount();
}

export function mountMac(workbook, ports, storage, publish) {
  return mount(
    <WorkbookProvider initialWorkbook={workbook} initialSaveStatus="saved" ports={ports}>
      <MacMonitor publish={publish} syncStorage={storage} />
    </WorkbookProvider>
  );
}

export function mountPhone(publish) {
  const client = new QueryClient();
  const unmount = mount(
    <QueryClientProvider client={client}>
      <CloudAuthProvider>
        <WorkspaceProvider>
          <PhoneMonitor publish={publish} />
        </WorkspaceProvider>
      </CloudAuthProvider>
    </QueryClientProvider>
  );
  return () => {
    unmount();
    client.clear();
  };
}
