import { createRequire } from 'node:module';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { once, EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeChatChanges } from '../../src/shared/cavalry-chat-delta.js';

const require = createRequire(import.meta.url);
const { createCavalryChatController } = require('../../src/host/cavalry-chat-controller.cjs');
const book = { id: 'demo', name: 'Local finance book', transactions: [] };
const transaction = { id: 'txn-1', description: 'Private note', amount: 43 };
const next = { ...book, transactions: [transaction] };
const writes = {
  workbook_id: book.id,
  revision: 'version-1',
  request_id: 'chat-001',
  entries: [{ description: 'Tea', amount: 43 }]
};
const context = { name: 'get_workbook_context', args: {} };
const write = { name: 'record_transactions', args: writes };
const delta = encodeChatChanges([{ before: book, after: next, transactionId: transaction.id }]);
const receipt = { transactions: [{ transactionId: transaction.id }] };

// Real sockets and host journal. The stub renderer controls whether a staged candidate
// was durably saved and can deliberately disappear between prepare and confirmation.
function send(session, payload) {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: session.socket });
    let response = '';
    conn.setEncoding('utf8');
    conn.setTimeout(2500, () => conn.destroy(new Error('Chat test client timed out')));
    conn.on('connect', () =>
      conn.write(
        (typeof payload === 'string'
          ? payload
          : JSON.stringify({ token: session.token, ...payload })) + '\n'
      )
    );
    conn.on('data', (chunk) => {
      response += chunk;
    });
    conn.on('error', reject);
    conn.on('end', () => {
      try {
        resolve(response ? JSON.parse(response) : null);
      } catch (error) {
        reject(error);
      }
    });
  });
}

describe.skipIf(process.platform === 'win32')('Cavalry chat Unix socket and desktop IPC', () => {
  let userDataDir, sessionDir, sessionFile, controller, invoke, session;
  const renderer = new EventEmitter();
  const events = [];
  const launched = [];
  function createHost(production = false) {
    const origin = {};
    controller = createCavalryChatController({
      userDataDir,
      sessionDir,
      production,
      timeoutMs: 1500,
      openChat: (url) => launched.push(url),
      ipcMain: {
        handle(channel, handler) {
          expect(channel).toBe('cavalry-companion:chat');
          invoke = (message, event = origin) => handler(event, message);
        }
      },
      emit(channel, message) {
        expect(channel).toBe('cavalry-companion:chat-request');
        events.push(message);
        renderer.emit('request', message);
      },
      assertTrustedSender(sender) {
        if (sender !== origin) throw new Error('Untrusted IPC sender');
      }
    });
    controller.register();
  }

  async function bind(workbookId = book.id, enable = true) {
    const result = await invoke({ action: 'bind', workbookId, enable });
    expect(result).toEqual({ ok: true, connected: true });
    session = JSON.parse(await readFile(sessionFile, 'utf8'));
  }

  async function startRequest(payload) {
    const request = once(renderer, 'request', { signal: AbortSignal.timeout(1500) });
    const reply = send(session, payload);
    const [event] = await request;
    return { event, reply, dispatch: (details) => invoke({ id: event.id, ...details }) };
  }

  async function post() {
    const pending = await startRequest(write);
    expect(await pending.dispatch({ action: 'prepare', delta, receipt })).toEqual({ ok: true });
    await pending.dispatch({
      action: 'respond',
      response: { ok: true, result: { changed: true } }
    });
    return pending.reply;
  }

  beforeEach(async () => {
    // Keep the path short enough for the 104-byte macOS sockaddr_un field.
    userDataDir = await mkdtemp('/tmp/cavalry-socket-');
    sessionDir = path.join(userDataDir, 'session');
    sessionFile = path.join(sessionDir, 'active.json');
    events.length = 0;
    launched.length = 0;
    createHost();
  });
  afterEach(async () => {
    await controller.stop();
    await rm(userDataDir, { recursive: true, force: true });
  });

  it('preserves local recovery warnings on identical retries', async () => {
    await bind();
    const pending = await startRequest(write);
    expect(await pending.dispatch({ action: 'prepare', delta, receipt })).toEqual({ ok: true });
    await pending.dispatch({
      action: 'respond',
      response: { ok: true, result: { changed: true, storage: 'file_sync_pending' } }
    });
    const original = await pending.reply;
    expect(original).toMatchObject({
      ok: true,
      result: {
        status: 'saved',
        storage: 'file_sync_pending',
        message: expect.stringMatching(/Do not repeat/)
      }
    });
    expect(await send(session, write)).toMatchObject({
      ok: true,
      result: { ...original.result, replayed: true }
    });
  });

  it('pins the original app after pairing even when a preview is running', async () => {
    await bind();
    const preview = controller;
    try {
      createHost(true);
      sessionFile = path.join(sessionDir, 'mac.json');
      await bind();
      expect(session.socket).toBeTruthy();
      await controller.stop();
      expect(JSON.parse(await readFile(sessionFile, 'utf8'))).toEqual({});
      expect(
        JSON.parse(await readFile(path.join(sessionDir, 'active.json'), 'utf8')).socket
      ).toBeTruthy();
    } finally {
      await preview.stop();
    }
  });

  it('opens only a fixed local Cavalry composer from the trusted app with a matching pairing', async () => {
    const request = { action: 'open-chat', workbookId: book.id, url: 'https://example.invalid/' };
    expect((await invoke(request)).ok).toBe(false);
    await bind();
    await expect(invoke(request, {})).rejects.toThrow('Untrusted IPC sender');
    expect((await invoke({ ...request, workbookId: 'other' })).ok).toBe(false);
    expect((await send(session, { name: 'open-chat', args: {} })).error.code).toBe('unknown_tool');
    expect(launched).toHaveLength(0);
    expect((await invoke(request)).ok).toBe(true);
    expect(launched.map(decodeURIComponent)).toEqual([
      'codex://new?prompt=[@Cavalry](plugin://cavalry@cavalry-local) '
    ]);
  });

  it('requires an explicit grant, authenticates privately, rejects malformed requests and revokes immediately', async () => {
    await expect(invoke({ action: 'bind', workbookId: book.id, enable: true }, {})).rejects.toThrow(
      'Untrusted IPC sender'
    );
    expect(await invoke({ action: 'bind', workbookId: book.id })).toEqual({
      ok: true,
      connected: false
    });
    await expect(stat(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await bind();
    for (const [file, mode] of [
      [sessionDir, 0o700],
      [sessionFile, 0o600],
      [session.socket, 0o600]
    ]) {
      expect((await stat(file)).mode & 0o777).toBe(mode);
    }
    const previous = session;
    expect(await send(session, { ...context, token: 'invalid' })).toBeNull();
    expect(await send(session, '{')).toBeNull();
    expect(await send(session, { name: 'delete_workbook', args: {} })).toMatchObject({
      ok: false,
      error: { code: 'unknown_tool' }
    });
    expect(await send(session, { ...write, args: [] })).toMatchObject({
      error: { code: 'invalid_arguments' }
    });
    expect(
      await send(session, { ...write, args: { ...writes, workbook_id: 'other' } })
    ).toMatchObject({ error: { code: 'workbook_changed' } });
    for (const args of [
      { ...writes, request_id: '../not-an-id' },
      { ...writes, revision: '' }
    ]) {
      expect(await send(session, { ...write, args })).toMatchObject({
        error: { code: 'invalid_request' }
      });
    }
    expect(events).toEqual([]);
    const pending = await startRequest(context);
    expect(JSON.stringify(pending.event)).not.toContain(session.token);
    expect(await invoke({ action: 'bind', workbookId: book.id, enable: false })).toEqual({
      ok: true,
      connected: false
    });
    expect(await pending.reply).toMatchObject({ error: { code: 'not_connected' } });
    await expect(stat(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await invoke({ action: 'bind', workbookId: book.id })).toEqual({
      ok: true,
      connected: false
    });
    await bind();
    expect(session.token).not.toBe(previous.token);
    expect(await send(session, { ...context, token: previous.token })).toBeNull();
  });

  it('forwards the active workbook only, ignores stale renderer replies and serializes requests', async () => {
    await bind();
    const pending = await startRequest(context);
    expect(pending.event).toMatchObject({ workbookId: book.id, args: {}, name: context.name });
    const queued = startRequest(context);
    expect(await invoke({ action: 'respond', id: 'old', response: { ok: true } })).toMatchObject({
      ok: false
    });
    expect(await pending.dispatch({ action: 'prepare', delta, receipt })).toMatchObject({
      ok: false
    });
    const response = { ok: true, result: { workbook_id: book.id, revision: 'version-1' } };
    await pending.dispatch({ action: 'respond', response });
    expect(await pending.reply).toEqual(response);
    const second = await queued;
    expect(second.event.id).not.toBe(pending.event.id);
    await second.dispatch({ action: 'respond', response });
    expect(await second.reply).toEqual(response);
    const other = await invoke({ action: 'bind', workbookId: 'different-book' });
    expect(other.connected).toBe(false);
    await expect(stat(sessionFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('returns a verified receipt and replays it once without exposing snapshots, even after relaunch', async () => {
    await bind();
    const result = await post();
    expect(result).toMatchObject({
      ok: true,
      result: { ...receipt, changed: true, replayed: false, status: 'saved' }
    });
    const { run_id, revision_ids } = result.result;
    expect(revision_ids).toHaveLength(1);
    await controller.stop();
    createHost();
    expect(await invoke({ action: 'bind', workbookId: book.id })).toEqual({
      ok: true,
      connected: true
    });
    session = JSON.parse(await readFile(sessionFile, 'utf8'));
    const retry = await send(session, {
      ...write,
      args: { ...writes, revision: 'version-2', entries: [{ amount: 43, description: 'Tea' }] }
    });
    expect(retry).toEqual({ ok: true, result: { ...result.result, replayed: true } });
    const conflict = await send(session, {
      ...write,
      args: { ...writes, entries: [{ amount: 99 }] }
    });
    expect(conflict).toMatchObject({ ok: false, error: { code: 'request_conflict' } });
    const history = await send(session, {
      name: 'get_change_history',
      args: { workbook_id: book.id }
    });
    expect(history).toMatchObject({
      ok: true,
      result: { runs: [{ runId: run_id, revisionIds: revision_ids, status: 'committed' }] }
    });
    expect(JSON.stringify([history, retry])).not.toMatch(
      /Private note|finance book|workbook_id|receipt/
    );
    expect(events).toHaveLength(1);
  });

  it('distinguishes a blocked credential from disconnection without leaking the value', async () => {
    await bind();
    const pending = await startRequest(write);
    const failed = await pending.dispatch({
      action: 'prepare',
      delta: { ...delta, base: { ...book, settings: { token: 'never-return-this' } } }
    });
    expect(failed).toMatchObject({
      ok: false,
      error: {
        code: 'journal_sensitive_field',
        message: expect.stringContaining('No edit was applied')
      }
    });
    expect(JSON.stringify(failed)).not.toMatch(/never-return-this|connection/i);
    await pending.dispatch({ action: 'respond', response: failed });
    expect(await pending.reply).toEqual(failed);
    expect((await post()).result.status).toBe('saved');
  });

  it('refuses to retry an uncertain save and does not accept late acknowledgements', async () => {
    await bind();
    const pending = await startRequest(write);
    expect(await pending.dispatch({ action: 'prepare', delta, receipt })).toEqual({ ok: true });
    await invoke({ action: 'bind', enable: false, workbookId: book.id });
    expect(await pending.reply).toMatchObject({ error: { code: 'save_uncertain' } });
    await bind();
    expect(
      await pending.dispatch({
        action: 'respond',
        response: { ok: true, result: { changed: true } }
      })
    ).toMatchObject({ ok: false });
    expect(await send(session, write)).toMatchObject({ error: { code: 'save_uncertain' } });
    expect(events).toHaveLength(1);
  });

  it('rejects cross-workbook staging, unverified saves and undo conflicts', async () => {
    await bind();
    const pending = await startRequest(write);
    expect(
      await pending.dispatch({
        action: 'prepare',
        delta: { ...delta, base: { ...book, id: 'another' } }
      })
    ).toMatchObject({ ok: false });
    await pending.dispatch({
      action: 'respond',
      response: { ok: true, result: { changed: true } }
    });
    expect(await pending.reply).toMatchObject({ error: { code: 'save_uncertain' } });
    const result = await post();
    const undo = await startRequest({
      name: 'undo_change',
      args: {
        workbook_id: book.id,
        request_id: 'revert-1',
        revision: 'version-2',
        revision_id: result.result.revision_ids[0]
      }
    });
    const edited = { ...next, transactions: [{ ...transaction, amount: 12 }] };
    expect(await undo.dispatch({ action: 'undo', workbook: edited })).toMatchObject({
      error: { code: 'undo_conflict' }
    });
    const preview = await undo.dispatch({ action: 'undo', workbook: next });
    expect(preview).toMatchObject({
      ok: true,
      workbook: book,
      revisionIds: result.result.revision_ids
    });
    expect(await undo.dispatch({ action: 'prepare', receipt: { count: 1 } })).toEqual({ ok: true });
    await undo.dispatch({ action: 'respond', response: { ok: true, result: { changed: true } } });
    expect(await undo.reply).toMatchObject({
      ok: true,
      result: { changed: true, status: 'saved', count: 1 }
    });
  });
});
