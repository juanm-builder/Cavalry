import fs from 'node:fs/promises';
import path from 'node:path';

import {
  deserializeWorkbookFromFile,
  serializeWorkbookForSave,
  WorkbookPersistenceError
} from '@cavalry/finance-core/application/workbook/workbook-persistence-service.js';

const pendingWritesByFileSystem = new WeakMap();
const pendingDirectorySyncs = new WeakMap();

async function syncDirectory(fileSystem, directoryPath) {
  const directory = await fileSystem.open(directoryPath, 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
  return true;
}

// macOS can stall opening a protected folder even after the file was synced
// and renamed. Only the directory flush can outlive a linked-file save. It
// never writes or removes a file, and it always closes a late directory handle.
async function syncLinkedDirectory(fileSystem, directoryPath, timeoutMs) {
  let pending = pendingDirectorySyncs.get(fileSystem);
  if (!pending) {
    pending = new Map();
    pendingDirectorySyncs.set(fileSystem, pending);
  }
  const previous = pending.get(directoryPath);
  if (previous) {
    // Don't occupy another filesystem worker for each subsequent save. The
    // existing flush started before this rename, so schedule one fresh flush.
    previous.again = true;
    return false;
  }
  const task = { again: false };
  pending.set(directoryPath, task);
  async function flush() {
    try {
      do {
        task.again = false;
        await syncDirectory(fileSystem, directoryPath);
      } while (task.again);
      return true;
    } finally {
      pending.delete(directoryPath);
    }
  }
  let timer;
  try {
    return await Promise.race([
      flush(),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function getWorkbookIdentityFromText(text) {
  return deserializeWorkbookFromFile(text, { rejectInvalid: true }).workbook.id;
}

async function fileExists(filePath, fileSystem) {
  try {
    await fileSystem.access(filePath);
    return true;
  } catch (_error) {
    return false;
  }
}

export function getWorkbookBackupPath(filePath, options = {}) {
  if (options.backupPath) {
    return String(options.backupPath);
  }
  return `${String(filePath)}.bak`;
}

export async function createWorkbookBackup(filePath, options = {}) {
  const fileSystem = options.fs || fs;
  const backupPath = getWorkbookBackupPath(filePath, options);
  if (options.skipBackup === true) {
    return {
      created: false,
      backupPath
    };
  }
  if (!(await fileExists(filePath, fileSystem))) {
    return {
      created: false,
      backupPath
    };
  }
  await fileSystem.copyFile(filePath, backupPath);
  return {
    created: true,
    backupPath
  };
}

export async function readWorkbookFileWithRecovery(filePath, options = {}) {
  const fileSystem = options.fs || fs;
  const targetPath = String(filePath || '');
  const backupPath = getWorkbookBackupPath(targetPath, options);
  let primaryError = null;

  try {
    const text = await fileSystem.readFile(targetPath, 'utf8');
    const decoded = deserializeWorkbookFromFile(text, { rejectInvalid: true });
    const stats = await fileSystem.stat(targetPath);
    return {
      text,
      decoded,
      savedAt: stats.mtime.toISOString(),
      recoveredFromBackup: false,
      backupPath: ''
    };
  } catch (error) {
    primaryError = error;
  }

  try {
    const text = await fileSystem.readFile(backupPath, 'utf8');
    const decoded = deserializeWorkbookFromFile(text, { rejectInvalid: true });
    const stats = await fileSystem.stat(backupPath);
    return {
      text,
      decoded,
      savedAt: stats.mtime.toISOString(),
      recoveredFromBackup: true,
      backupPath,
      warning: 'The active workbook was unreadable. Cavalry loaded its last valid backup.'
    };
  } catch (backupError) {
    if (primaryError && typeof primaryError === 'object') {
      primaryError.backupError = backupError;
    }
    throw primaryError;
  }
}

export async function safeWriteWorkbookFile(filePath, text, options = {}) {
  const fileSystem = options.fs || fs;
  const pathApi = options.path || path;
  const key = pathApi.resolve(String(filePath || ''));
  let pendingWrites = pendingWritesByFileSystem.get(fileSystem);
  if (!pendingWrites) {
    pendingWrites = new Map();
    pendingWritesByFileSystem.set(fileSystem, pendingWrites);
  }
  // A workbook and its rolling backup share paths, so overlapping saves must finish
  // in request order. Independent workbook files can still be written concurrently.
  const previous = pendingWrites.get(key) || Promise.resolve();
  const write = previous
    .catch(() => undefined)
    .then(() => writeWorkbookFile(filePath, text, options));
  pendingWrites.set(key, write);
  try {
    return await write;
  } finally {
    if (pendingWrites.get(key) === write) pendingWrites.delete(key);
  }
}

async function writeWorkbookFile(filePath, text, options) {
  const fileSystem = options.fs || fs;
  const pathApi = options.path || path;
  const targetPath = String(filePath || '');
  if (!targetPath) {
    throw new WorkbookPersistenceError('Workbook file path is required.', {
      code: 'workbook_file_path_required'
    });
  }

  // Write-then-rename prevents a partial write from replacing the last valid workbook.
  const tempPath = options.tempPath || `${targetPath}.tmp`;
  await fileSystem.mkdir(pathApi.dirname(targetPath), { recursive: true });
  const backup = await createWorkbookBackup(
    targetPath,
    Object.assign({}, options, {
      fs: fileSystem
    })
  );

  try {
    const handle = await fileSystem.open(tempPath, 'w', 0o600);
    try {
      await handle.writeFile(String(text || ''), 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (typeof options.beforeRename === 'function') {
      await options.beforeRename({
        targetPath,
        tempPath,
        backupPath: backup.backupPath
      });
    }
    await fileSystem.rename(tempPath, targetPath);
  } catch (error) {
    try {
      await fileSystem.rm(tempPath, { force: true });
    } catch (_cleanupError) {
      // Cleanup is best-effort so the original write failure remains observable.
    }
    throw error;
  }

  // Never time out the temporary file sync, backup, or rename. Save As and
  // direct persistence callers still require full directory durability.
  const directoryPath = pathApi.dirname(targetPath);
  const synced =
    options.directorySyncTimeoutMs > 0
      ? await syncLinkedDirectory(fileSystem, directoryPath, options.directorySyncTimeoutMs)
      : await syncDirectory(fileSystem, directoryPath);
  const stats = await fileSystem.stat(targetPath);
  return {
    ok: synced,
    ...(!synced ? { fileSyncPending: true } : {}),
    filePath: targetPath,
    savedAt: stats.mtime.toISOString(),
    backupPath: backup.created ? backup.backupPath : '',
    tempPath
  };
}

export async function safeWriteWorkbook(filePath, workbook, options = {}) {
  const serialized = serializeWorkbookForSave(workbook, options);
  const write = await safeWriteWorkbookFile(filePath, serialized.html, options);
  return Object.assign({}, write, {
    validation: serialized.validation
  });
}
