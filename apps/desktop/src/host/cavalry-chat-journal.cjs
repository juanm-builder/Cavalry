'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal, promisify } = require('node:util');
const { gzip, gunzip } = require('node:zlib');

const compress = promisify(gzip);
const expand = promisify(gunzip);
const MAX_RUN_BYTES = 64 * 1024 * 1024;
const MAX_BASE_BYTES = 25 * 1024 * 1024;
const MAX_RECEIPT_BYTES = 128 * 1024;
const MAX_CHANGES = 100;
const RUN_ID = /^run_[a-f0-9]{64}$/;
const REVISION_ID = /^rev_([a-f0-9]{64})_([1-9]\d{0,2})$/;
const { encodeChatChanges, replayChatRevision } = require('../shared/cavalry-chat-delta.js');
const hash = (text) => createHash('sha256').update(text).digest('hex');

function requireValid(condition, code = 'journal_invalid') {
  if (condition) return;
  throw Object.assign(new Error('Cavalry could not verify the requested recovery record.'), {
    code
  });
}

function identifier(value) {
  requireValid(typeof value === 'string' && value.trim() && value.length <= 256);
  return value;
}

function runKey(workbookId, requestId) {
  return 'run_' + hash(JSON.stringify([identifier(workbookId), identifier(requestId)]));
}

function secretKey(key) {
  return /^(?:authorization|cookie|password|apiKey|accessToken|refreshToken|idToken|token|clientSecret|secret|privateKey|credentials)$/i.test(
    key.replace(/[-_]/g, '')
  );
}

// Persist finance data only. Do not journal HTTP envelopes, file attachments or provider credentials.
function storageState(value) {
  return ['file_sync_pending', 'local_recovery'].includes(value) ? { storage: value } : {};
}

function safeReceipt(receipt) {
  const text = JSON.stringify(receipt ?? null, (key, value) => {
    if (
      secretKey(key) ||
      /^(headers|workbook|before|after|attachments|source_prompt|raw|prompt)$/i.test(key)
    )
      return undefined;
    if (typeof value === 'string' && /^(?:Bearer\s|sk-[a-z0-9_-]{16,})/i.test(value))
      return undefined;
    return value;
  });
  requireValid(text && Buffer.byteLength(text) <= MAX_RECEIPT_BYTES, 'journal_receipt_invalid');
  return JSON.parse(text);
}

function workbookJson(value) {
  return JSON.stringify(value, (key, item) => {
    requireValid(!(secretKey(key) && item), 'journal_sensitive_field');
    requireValid(key !== '__proto__' && !(typeof item === 'number' && !Number.isFinite(item)));
    return item;
  });
}

async function syncDirectory(directory) {
  const handle = await fs.open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function privateDirectory(directory) {
  try {
    await fs.mkdir(directory, { mode: 0o700 });
    await syncDirectory(path.dirname(directory));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const stat = await fs.lstat(directory);
  requireValid(
    stat.isDirectory() && (stat.mode & 0o077) === 0,
    'journal_private_directory_required'
  );
}

// Publish each complete file exactly once. Concurrent hosts cannot overwrite a prepared run.
async function publish(directory, name, contents) {
  const temp = path.join(directory, randomUUID() + '.tmp');
  const handle = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(contents);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.link(temp, path.join(directory, name));
    await syncDirectory(directory);
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

async function readFile(directory, name, maxBytes, optional = false) {
  let handle;
  try {
    handle = await fs.open(path.join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = await handle.stat();
    requireValid(
      stat.isFile() && stat.size <= maxBytes && (stat.mode & 0o077) === 0,
      'journal_corrupt'
    );
    return await handle.readFile();
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

function encode(value) {
  const json = JSON.stringify(value);
  return JSON.stringify({ json, checksum: hash(json) });
}

function decode(bytes) {
  try {
    const { json, checksum } = JSON.parse(bytes);
    requireValid(hash(json) === checksum);
    return JSON.parse(json);
  } catch {
    requireValid(false, 'journal_corrupt');
  }
}

// A prepared run survives a crash between workbook save and acknowledgement. Only the
// separate commit marker permits a success receipt. Missing markers never trigger a retry.
function createCavalryChatJournal({ userDataDir } = {}) {
  requireValid(path.isAbsolute(userDataDir || ''));
  const root = path.join(userDataDir, 'Chat Recovery');
  async function directoryFor(workbookId) {
    const directory = path.join(root, hash(identifier(workbookId)));
    await fs.mkdir(userDataDir, { mode: 0o700, recursive: true });
    await privateDirectory(root);
    await privateDirectory(directory);
    return directory;
  }

  async function readRun(directory, runId) {
    requireValid(RUN_ID.test(runId));
    const bytes = await readFile(directory, runId + '.json', 512 * 1024, true);
    if (!bytes) return null;
    const record = decode(bytes);
    requireValid(
      record.runId === runId && record.version === 1 && /^[a-f0-9]{64}$/.test(record.payloadHash),
      'journal_corrupt'
    );
    const marker = await readFile(directory, runId + '.commit', 1024, true);
    if (marker) {
      const { recordHash, committedAt, storage } = decode(marker);
      requireValid(recordHash === hash(bytes), 'journal_corrupt');
      record.committedAt = committedAt;
      Object.assign(record, storageState(storage));
    }
    return record;
  }

  function metadata(record, prepared = false) {
    const { runId, revisionIds, operation, createdAt, committedAt, transactionIds, undoOf } =
      record;
    return {
      runId,
      revisionIds,
      operation,
      createdAt,
      committedAt,
      transactionIds,
      undoOf,
      ...storageState(record.storage),
      status: committedAt ? 'committed' : prepared ? 'prepared' : 'uncertain'
    };
  }

  function result(record, prepared = false) {
    return {
      ...metadata(record, prepared),
      ...(record.committedAt ? { receipt: record.receipt } : {})
    };
  }

  async function lookup({ workbookId, requestId, requestFingerprint }) {
    const directory = await directoryFor(workbookId);
    const record = await readRun(directory, runKey(workbookId, requestId));
    if (!record) return null;
    if (requestFingerprint != null) {
      requireValid(record.fingerprint === hash(requestFingerprint), 'journal_request_conflict');
    }
    return result(record);
  }

  async function prepare({
    workbookId,
    requestId,
    requestFingerprint,
    operation,
    changes,
    receipt,
    undoOf = []
  }) {
    const prior = await lookup({ workbookId, requestId, requestFingerprint });
    if (prior) {
      requireValid(prior.operation === operation, 'journal_request_conflict');
      return prior;
    }
    requireValid(typeof operation === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(operation));
    requireValid(
      Array.isArray(changes) && changes.length && changes.length <= MAX_CHANGES,
      'journal_change_limit'
    );
    const targets = Array.isArray(undoOf) ? undoOf : [undoOf];
    requireValid(
      targets.length <= MAX_CHANGES &&
        targets.every((id) => RUN_ID.test(id) || REVISION_ID.test(id))
    );
    const directory = await directoryFor(workbookId);
    const runId = runKey(workbookId, requestId);
    const { base, revisions } = encodeChatChanges(changes);
    requireValid(
      base.id === workbookId && Buffer.byteLength(workbookJson(base)) <= MAX_BASE_BYTES,
      'journal_base_invalid'
    );
    revisions.forEach((item, index) => {
      item.revisionId = 'rev_' + runId.slice(4) + '_' + (index + 1);
    });
    const text = workbookJson({ base, revisions });
    requireValid(Buffer.byteLength(text) <= MAX_RUN_BYTES, 'journal_size_limit');
    const contents = await compress(text, { level: 1 });
    const payloadHash = hash(contents);
    const record = {
      version: 1,
      runId,
      operation,
      createdAt: new Date().toISOString(),
      revisionIds: revisions.map((item) => item.revisionId),
      transactionIds: revisions.map((item) => item.transactionId),
      fingerprint: requestFingerprint == null ? null : hash(requestFingerprint),
      undoOf: targets,
      receipt: safeReceipt(receipt),
      payloadHash
    };
    const payloadName = payloadHash + '.json.gz';
    try {
      await publish(directory, payloadName, contents);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    requireValid(
      hash(await readFile(directory, payloadName, MAX_RUN_BYTES + 1024 * 1024)) === payloadHash,
      'journal_corrupt'
    );
    try {
      await publish(directory, runId + '.json', encode(record));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await lookup({ workbookId, requestId, requestFingerprint });
      requireValid(existing && existing.operation === operation, 'journal_request_conflict');
      return existing;
    }
    return result(record, true);
  }

  async function commit({ workbookId, runId, storage }) {
    const directory = await directoryFor(workbookId);
    const record = await readRun(directory, runId);
    requireValid(record, 'journal_missing');
    if (record.committedAt) return result(record);
    const marker = {
      recordHash: hash(encode(record)),
      committedAt: new Date().toISOString(),
      ...storageState(storage)
    };
    try {
      await publish(directory, runId + '.commit', encode(marker));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    return result(await readRun(directory, runId));
  }

  async function list({ workbookId, limit = 25 }) {
    const directory = await directoryFor(workbookId);
    const files = (await fs.readdir(directory, { withFileTypes: true })).filter(
      (entry) =>
        entry.isFile() && entry.name.endsWith('.json') && RUN_ID.test(entry.name.slice(0, -5))
    );
    const records = [];
    for (const entry of files)
      records.push(metadata(await readRun(directory, entry.name.slice(0, -5))));
    return records
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(Number(limit) || 25, 100)));
  }

  async function load({ workbookId, runId, revisionId }) {
    requireValid(Boolean(runId) !== Boolean(revisionId));
    if (revisionId) {
      const match = REVISION_ID.exec(revisionId);
      requireValid(match);
      runId = 'run_' + match[1];
    }
    const directory = await directoryFor(workbookId);
    const record = await readRun(directory, runId);
    requireValid(
      record && (!revisionId || record.revisionIds.includes(revisionId)),
      'journal_missing'
    );
    const contents = await readFile(
      directory,
      record.payloadHash + '.json.gz',
      MAX_RUN_BYTES + 1024 * 1024
    );
    requireValid(hash(contents) === record.payloadHash, 'journal_corrupt');
    const { base, revisions } = JSON.parse(
      await expand(contents, { maxOutputLength: MAX_RUN_BYTES })
    );
    requireValid(
      base.id === workbookId &&
        equal(
          revisions.map((r) => r.revisionId),
          record.revisionIds
        ),
      'journal_corrupt'
    );
    return { record, base, revisions };
  }

  // Full prior versions remain local. They must never be returned as tool results.
  async function getSnapshot({ workbookId, revisionId }) {
    const { base, revisions } = await load({ workbookId, revisionId });
    let workbook = base;
    for (const revision of revisions) {
      if (revision.revisionId === revisionId) return workbook;
      const step = replayChatRevision(workbook, revision, false);
      requireValid(!step.conflicts.length, 'journal_corrupt');
      workbook = step.workbook;
    }
    requireValid(false, 'journal_missing');
  }

  async function previewUndo({ workbook, revisionId, runId }) {
    const { record, revisions } = await load({ workbookId: workbook.id, revisionId, runId });
    requireValid(record.committedAt, 'journal_uncertain');
    const targets = revisions
      .filter((item) => !revisionId || item.revisionId === revisionId)
      .reverse();
    const revisionIds = targets.map((item) => item.revisionId);
    const changes = [];
    let current = workbook;
    for (const revision of targets) {
      const step = replayChatRevision(current, revision, true);
      if (step.conflicts.length)
        return { ok: false, revisionIds, conflicts: step.conflicts, changes: [] };
      changes.push({
        before: current,
        after: step.workbook,
        transactionId: revision.transactionId
      });
      current = step.workbook;
    }
    return { ok: true, workbook: current, revisionIds, conflicts: [], changes };
  }

  return { prepare, commit, lookup, list, getSnapshot, previewUndo };
}

module.exports = { createCavalryChatJournal };
