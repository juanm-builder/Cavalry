'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { randomBytes, randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { createCavalryChatJournal } = require('./cavalry-chat-journal.cjs');
const { decodeChatChanges } = require('../shared/cavalry-chat-delta.js');

// This fixed link opens an unsent composer. Never put workbook data or user
// input into a URL and never accept a destination from the plugin.
const composer =
  'codex://new?prompt=' + encodeURIComponent('[@Cavalry](plugin://cavalry@cavalry-local) ');
const launchChat = (url) =>
  promisify(execFile)('/usr/bin/open', ['-b', 'com.openai.codex', url], { timeout: 5000 });

const READ = new Set([
  'get_workbook_context',
  'read_notes',
  'read_record_memo',
  'get_desktop_context',
  'find_transactions',
  'analyze_spending',
  'get_change_history',
  'list_financial_actions'
]);
const LOCAL_CONTROL = new Set(['desktop_action', 'change_notes']);
const WRITE = new Set([
  'record_transactions',
  'update_transaction',
  'delete_transactions',
  'undo_change',
  'apply_financial_actions'
]);
const fail = (code, message) => ({ ok: false, error: { code, message } });
const unavailable = () =>
  fail(
    'not_connected',
    'Open the paired workbook and enable ChatGPT in Cavalry Settings → Assistant.'
  );
const uncertain = () =>
  fail(
    'save_uncertain',
    'Check Transactions and change history before retrying. This request might already have been saved.'
  );
// Errors before the renderer is allowed to save are distinct from a lost save receipt.
// Don't send filesystem paths, workbook fields or the contents of an exception to ChatGPT.
function recoveryFailure(error) {
  const code = error?.code;
  if (code === 'journal_sensitive_field')
    return fail(
      code,
      'A protected credential field blocked the recovery point. No edit was applied. Keep credentials out of the workbook. Do not request secrets or retry automatically.'
    );
  if (code === 'journal_request_conflict')
    return fail('request_conflict', 'Use a new request_id for different edits.');
  if (code === 'journal_missing' || code === 'journal_uncertain')
    return fail(
      code,
      'No verified recovery point was found for this undo. Check get_change_history for a committed change.'
    );
  if (code === 'ENOSPC' || code === 'EDQUOT')
    return fail(
      'journal_storage_full',
      'Cavalry needs more free space for recovery. No edit was applied.'
    );
  if (code === 'journal_private_directory_required' || code === 'EACCES' || code === 'EPERM')
    return fail(
      'journal_access_denied',
      'Cavalry cannot access its private recovery folder. Check its permissions. No edit was applied.'
    );
  return fail(
    code?.startsWith('journal_') ? code : 'journal_unavailable',
    'Cavalry could not verify the recovery record. No edit was applied. Check change history before retrying.'
  );
}
const stable = (v) =>
  JSON.stringify(v, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, value[k]])
        )
      : value
  );

async function privateJson(file, value) {
  const temp = file + '.' + randomUUID();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  await fs.rename(temp, file);
}

// One private, per-user Unix socket. Only the explicitly paired workbook is reachable.
// The session token is never passed through the model, renderer, command line or logs.
function createCavalryChatController({
  userDataDir,
  ipcMain,
  emit,
  assertTrustedSender,
  openChat = launchChat,
  sessionDir = path.join(os.homedir(), '.cavalry-chat'),
  production = false,
  timeoutMs = 60000
}) {
  const grantFile = path.join(userDataDir, 'chat-workbook.json');
  const sessionFile = path.join(sessionDir, production ? 'mac.json' : 'active.json');
  const journal = createCavalryChatJournal({ userDataDir });
  let activeId = '',
    allowedId = '',
    server = null,
    socketPath = '',
    token = '',
    current = null;
  let control = Promise.resolve();
  const connected = () => !!(server && allowedId && allowedId === activeId);

  async function stop() {
    token = '';
    if (current) current.finish(current.prepared ? uncertain() : unavailable());
    if (!server) return;
    const previous = server;
    server = null;
    previous.close();
    const meta = await fs
      .readFile(sessionFile, 'utf8')
      .then(JSON.parse)
      .catch(() => null);
    if (meta?.socket === socketPath) {
      // A disconnected production workbook must never silently route requests
      // to a separate development or preview workbook on the same Mac.
      if (production) await privateJson(sessionFile, {});
      else await fs.rm(sessionFile, { force: true });
    }
  }

  async function start() {
    if (server) return;
    await fs.mkdir(sessionDir, { recursive: true, mode: 0o700 });
    const stat = await fs.lstat(sessionDir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw new Error('The Cavalry Chat session folder must be private.');
    socketPath = path.join(sessionDir, randomBytes(10).toString('hex') + '.sock');
    token = randomBytes(32).toString('hex');
    // ChatGPT often asks for history, balances and spending in parallel.
    // Serialize this session's calls so each read sees a complete saved state.
    let pending = Promise.resolve();
    const listener = net.createServer((client) => {
      client.on('error', () => client.destroy());
      client.setTimeout(timeoutMs + 5000, () => client.destroy());
      let line = '',
        accepted = false;
      client.setEncoding('utf8');
      client.on('data', (chunk) => {
        if (accepted) return;
        line += chunk;
        if (Buffer.byteLength(line) > 384 * 1024) return client.destroy();
        if (!line.includes('\n')) return;
        accepted = true;
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          return client.destroy();
        }
        if (!token || request?.token !== token || listener !== server) return client.destroy();
        pending = pending
          .then(() => {
            if (client.destroyed || listener !== server || request.token !== token)
              return unavailable();
            return run(request);
          })
          .catch((err) =>
            err?.code?.startsWith('journal_')
              ? recoveryFailure(err)
              : fail(
                  'request_failed',
                  'Cavalry could not verify this request. Check the app before retrying.'
                )
          )
          .then((result) => {
            if (!client.destroyed) client.end(JSON.stringify(result) + '\n');
          });
      });
    });
    listener.maxConnections = 12;
    await new Promise((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(socketPath, resolve);
    });
    server = listener;
    try {
      await fs.chmod(socketPath, 0o600);
      await privateJson(sessionFile, { socket: socketPath, token });
    } catch (error) {
      await stop();
      throw error;
    }
  }

  async function bind({ workbookId, enable }) {
    activeId = typeof workbookId === 'string' ? workbookId : '';
    if (typeof enable === 'boolean') {
      if (!activeId && enable) return unavailable();
      await stop();
      allowedId = '';
      if (enable) await start();
      try {
        await privateJson(grantFile, { workbookId: enable ? activeId : '' });
        allowedId = enable ? activeId : '';
      } catch (error) {
        await stop();
        throw error;
      }
    } else {
      const grant = await fs
        .readFile(grantFile, 'utf8')
        .then(JSON.parse)
        .catch(() => null);
      allowedId = grant?.workbookId || '';
    }
    if (activeId && activeId === allowedId) await start();
    else await stop();
    return { ok: true, connected: connected() };
  }

  function saved(record, replayed = false) {
    return {
      ok: true,
      result: {
        ...record.receipt,
        changed: true,
        status: 'saved',
        ...(record.storage
          ? {
              storage: record.storage,
              message:
                record.storage === 'file_sync_pending'
                  ? 'Saved in Cavalry on this Mac. The linked file sync was still pending. Do not repeat this edit.'
                  : 'Saved in Cavalry on this Mac. No linked file update was verified. Do not repeat this edit.'
            }
          : {}),
        run_id: record.runId,
        revision_ids: record.revisionIds,
        replayed
      }
    };
  }

  async function run({ name, args, token: requestToken }) {
    if (!connected()) return unavailable();
    if (!READ.has(name) && !WRITE.has(name) && !LOCAL_CONTROL.has(name))
      return fail('unknown_tool', 'Unsupported Cavalry tool.');
    if (!args || typeof args !== 'object' || Array.isArray(args))
      return fail('invalid_arguments', 'Supply an object.');
    const workbookId = activeId;
    if (
      (name !== 'get_workbook_context' && args.workbook_id !== workbookId) ||
      (args.workbook_id && args.workbook_id !== workbookId)
    )
      return fail('workbook_changed', 'Read get_workbook_context again.');
    const { request_id: requestId, workbook_id: _, revision, ...payload } = args;
    if (name === 'get_change_history') {
      const limit = Math.min(50, Math.max(1, Number(payload.limit) || 10));
      const runs = await journal.list({ workbookId, limit });
      return connected() && activeId === workbookId && requestToken === token
        ? { ok: true, result: { runs } }
        : unavailable();
    }
    const write = WRITE.has(name);
    const requestFingerprint = stable({ name, payload });
    if (write || LOCAL_CONTROL.has(name)) {
      if (
        typeof requestId !== 'string' ||
        !/^[a-zA-Z0-9_.:-]{1,128}$/.test(requestId) ||
        typeof revision !== 'string' ||
        !revision
      )
        return fail(
          'invalid_request',
          'Provide request_id and the current workbook revision from get_workbook_context.'
        );
    }
    if (write) {
      const previous = await journal.lookup({ workbookId, requestId, requestFingerprint });
      if (!connected() || activeId !== workbookId || requestToken !== token) return unavailable();
      if (previous) return previous.status === 'committed' ? saved(previous, true) : uncertain();
    }
    return await new Promise((resolve) => {
      const id = randomUUID();
      const timer = setTimeout(
        () =>
          finish(
            current?.prepared
              ? uncertain()
              : fail('timeout', 'Cavalry did not respond. Check the open workbook.')
          ),
        timeoutMs
      );
      function finish(value) {
        if (current?.id !== id) return;
        clearTimeout(timer);
        current = null;
        resolve(value);
      }
      current = { id, name, write, workbookId, requestId, requestFingerprint, payload, finish };
      emit('cavalry-companion:chat-request', {
        id,
        name,
        workbookId,
        revision,
        args: payload,
        ...(LOCAL_CONTROL.has(name) ? { requestId } : {})
      });
    });
  }

  async function handle(message) {
    const { action, id } = message;
    if (action === 'open-chat') {
      if (!connected() || message.workbookId !== activeId) return unavailable();
      await openChat(composer);
      return { ok: true };
    }
    if (action === 'bind') {
      control = control.catch(() => {}).then(() => bind(message));
      return control;
    }
    const task = current;
    if (!task || task.id !== id || task.workbookId !== activeId || !connected())
      return unavailable();
    const { workbookId, requestId, requestFingerprint, name } = task;
    if (action === 'undo' && name === 'undo_change' && message.workbook?.id === workbookId) {
      const { run_id: runId, revision_id: revisionId } = task.payload;
      if (!!runId === !!revisionId)
        return fail('invalid_undo', 'Use exactly one run_id or revision_id from history.');
      const undo = await journal.previewUndo({ workbook: message.workbook, runId, revisionId });
      if (!undo.ok)
        return fail('undo_conflict', 'Later changes conflict with this undo. No changes applied.');
      task.undo = undo;
      return { ok: true, workbook: undo.workbook, revisionIds: undo.revisionIds };
    }
    if (action === 'prepare' && task.write && !task.prepared) {
      const changes =
        name === 'undo_change' ? task.undo?.changes : decodeChatChanges(message.delta);
      if (
        !changes?.length ||
        changes.some((c) => c.before.id !== workbookId || c.after.id !== workbookId)
      )
        return unavailable();
      const record = await journal.prepare({
        workbookId,
        requestId,
        requestFingerprint,
        operation: name,
        changes,
        receipt: message.receipt,
        undoOf: task.undo?.revisionIds
      });
      if (task !== current || record.status !== 'prepared') return uncertain();
      task.prepared = record;
      return { ok: true };
    }
    if (action === 'respond') {
      let result = message.response;
      if (task.write && result?.ok && result.result?.changed) {
        if (!task.prepared) result = uncertain();
        else {
          try {
            result = saved(
              await journal.commit({
                workbookId,
                runId: task.prepared.runId,
                storage: result.result.storage
              })
            );
          } catch {
            result = uncertain();
          }
        }
      }
      task.finish(result || unavailable());
      return { ok: true };
    }
    return unavailable();
  }
  function register() {
    ipcMain.handle('cavalry-companion:chat', async (event, message) => {
      assertTrustedSender(event);
      try {
        return await handle(message);
      } catch (error) {
        if (message?.action === 'prepare' || message?.action === 'undo')
          return recoveryFailure(error);
        return fail(
          error?.code?.startsWith('journal_') ? error.code : 'chat_error',
          'Could not verify the ChatGPT connection or recovery data. Check the workbook and available storage.'
        );
      }
    });
  }
  return { register, stop };
}
module.exports = { createCavalryChatController };
