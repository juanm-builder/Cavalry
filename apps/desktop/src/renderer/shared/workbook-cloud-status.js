// Use the same wording in the workbook toolbar and in Account & sync.
// A local file save is independent of an acknowledged iCloud revision.
export function workbookCloudStatus(cloud = {}, save = {}) {
  const current = cloud.current || {};
  if (current.remoteDeleted)
    return { label: 'Removed from iCloud', tone: 'warn', icon: 'cloud_off' };
  if (cloud.status === 'initializing' || cloud.status === 'signing_in')
    return { label: 'Checking iCloud', tone: 'info', icon: 'cloud' };
  if (cloud.status !== 'signed_in' || cloud.syncPaused)
    return { label: 'On this Mac', tone: 'neutral', icon: 'computer' };
  if (
    current.conflict ||
    current.conflictNotice?.id ||
    current.syncBlocked ||
    ['conflict', 'attention'].includes(current.status) ||
    save.status === 'error'
  )
    return { label: 'Needs attention', tone: 'warn', icon: 'sync_problem' };
  if (current.status === 'retrying') return { label: 'Retrying', tone: 'info', icon: 'sync' };
  if (current.status === 'uploading')
    return { label: 'Syncing', tone: 'info', icon: 'cloud_upload' };
  if (
    ['pending', 'waiting'].includes(current.status) ||
    (current.linked &&
      current.autoSyncEnabled !== false &&
      ['dirty', 'saving'].includes(save.status))
  )
    return { label: 'Waiting', tone: 'info', icon: 'cloud_upload' };
  if (!current.linked) return { label: 'On this Mac', tone: 'neutral', icon: 'computer' };
  if (current.autoSyncEnabled === false)
    return { label: 'iCloud paused', tone: 'neutral', icon: 'pause_circle' };
  if (cloud.error && (!cloud.errorWorkbookId || cloud.errorWorkbookId === current.workbookId))
    return { label: 'Needs attention', tone: 'warn', icon: 'sync_problem' };
  if (cloud.libraryCheckOverdue) return { label: 'Check delayed', tone: 'info', icon: 'sync' };
  return { label: 'Synced', tone: 'good', icon: 'cloud_done' };
}
