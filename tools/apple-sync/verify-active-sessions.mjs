// Headless React integration. This deliberately does not import an app entry,
// user settings, Keychain, a native CloudKit module or a real workbook path.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import {
  submitManualTransactionCommand,
  deleteLedgerTransactionCommand
} from '@cavalry/finance-core';
import macBridge from '../../apps/desktop/src/host/cloud-workbook-controller.cjs';
import { isolatedMacHost } from './session-mac-host.mjs';

async function loadProviders(ios) {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const platform = path.join(here, 'session-platform.mjs');
  const temporary = await mkdtemp(path.join(tmpdir(), 'cavalry-active-sessions-'));
  const outfile = path.join(temporary, 'providers.cjs');
  try {
    await build({
      entryPoints: [path.join(here, 'session-probes.jsx')],
      bundle: true,
      format: 'cjs',
      jsx: 'automatic',
      platform: 'node',
      outfile,
      // A single test renderer needs one copy of React shared by both probes.
      alias: {
        phone: path.join(ios, 'src'),
        react: path.dirname(createRequire(import.meta.url).resolve('react/package.json')),
        '@tanstack/react-query': path.join(ios, 'node_modules/@tanstack/react-query'),
        'expo-crypto': 'node:crypto',
        'expo-sqlite': platform,
        'cavalry-cloudkit': platform,
        'react-native': platform,
        '@react-native-community/netinfo': platform
      },
      plugins: [
        {
          name: 'isolated-installation',
          setup(builder) {
            builder.onResolve({ filter: /security\/InstallationSecurity$/ }, () => ({
              path: platform
            }));
          }
        }
      ],
      define: { 'process.env.NODE_ENV': '"test"' }
    });
    return createRequire(import.meta.url)(outfile);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

function memoryStorage() {
  const entries = new Map();
  return {
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => entries.set(key, value),
    removeItem: (key) => entries.delete(key)
  };
}

export async function verifyActiveSessions({
  ios,
  owner,
  fixture,
  expense,
  library,
  nativeRequest
}) {
  const dom = new JSDOM('', { url: 'https://cavalry.invalid/', pretendToBeVisual: true });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    const providers = await loadProviders(ios);
    await exercisePair({ owner, fixture, expense, library, nativeRequest, providers });
  } finally {
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
  }
}

async function exercisePair({ owner, fixture, expense, library, nativeRequest, providers }) {
  const { localWorkbookRepository: sqlite } = providers;
  const workbookId = 'paired.' + randomUUID();
  const workbook = { ...structuredClone(fixture), id: workbookId };
  const trace = [];
  const commits = [];
  const errors = [];
  const macEvents = new Set();
  const macCache = memoryStorage();
  let phone, mac, held, metadata;
  let localMac = workbook;
  let isolatedPhone = false;
  let stopped = false;
  let quietHost;
  const missedNotifications = [];
  const paused = new Set();
  const views = {};
  const native = (device, payload) => {
    const event = nativeRequest(device, payload, paused.has(device));
    assert.equal(event.listing.ok, true);
    views[device] = event.listing;
    if (event.sent) {
      metadata = event.sent;
      commits.push([device, metadata.revision]);
    }
    return event;
  };
  const state = () => ({
    configured: true,
    status: 'signed_in',
    user: { id: owner },
    cloudEnvironment: 'Development',
    workbooks: views.mac?.workbooks ?? [metadata],
    pendingCount: views.mac?.pendingCount ?? 0
  });

  function deliver(target) {
    if (stopped) return;
    if (nativeRequest && paused.has(target)) return;
    if (nativeRequest && target === 'mac')
      native('mac', { operation: 'list', expectedAccountId: owner });
    if (target === 'mac') {
      for (const handler of macEvents) handler({ state: state() });
    } else if (!isolatedPhone) providers.notifyPhone(workbookId);
  }

  async function transport(device, payload) {
    const { operation } = payload;
    trace.push([device, operation, payload.expectedRevision, metadata?.revision, payload.refresh]);
    if (nativeRequest) {
      const event = native(device, payload);
      if (event.sent) {
        const recipient = device === 'mac' ? 'phone' : 'mac';
        if (quietHost) missedNotifications.push(recipient);
        else setTimeout(() => deliver(recipient), 2);
      }
      return event.response;
    }
    if (device === 'phone' && (operation === 'sync' || operation === 'status')) {
      return {
        ok: true,
        cloudEnvironment: 'Development',
        account: { status: 'available', userId: owner },
        pendingCount: 0,
        lastSyncAt: metadata.updatedAt
      };
    }
    if (operation === 'save' && device === held?.device) {
      const gate = held;
      held = null;
      await gate.release.promise;
    }
    if (device === 'phone' && isolatedPhone && operation === 'save') {
      return { ok: false, code: 'cloud_upload_failed', error: 'Offline', retryable: true };
    }
    const result = await library.request(payload);
    if (result.ok && operation === 'save') {
      metadata = result.metadata;
      commits.push([device, metadata.revision]);
      const target = device === 'mac' ? 'phone' : 'mac';
      // Batched duplicate notifications are normal. Neither callback is
      // allowed to trigger an echo of a downloaded copy back to the sender.
      setTimeout(() => {
        deliver(target);
        deliver(target);
      }, 2);
    }
    return result;
  }

  const controller = macBridge.createCloudWorkbookController({
    cloudKit: { request: (payload) => transport('mac', payload) }
  });
  const ports = {
    cloud: {
      subscribe(handler) {
        macEvents.add(handler);
        return () => macEvents.delete(handler);
      },
      async invoke(command, payload) {
        if (quietHost) return quietHost.invoke(command, payload);
        if (command === 'getState') return { ok: true, state: state() };
        if (!['uploadWorkbook', 'downloadWorkbook'].includes(command)) {
          errors.push(command);
          throw new Error(command);
        }
        const result = await controller[command]({
          ...payload,
          expectedAccountId: payload.expectedUserId
        });
        return { ...result, state: state() };
      }
    },
    workbookStorage: {
      async save(value) {
        localMac = structuredClone(value);
        return { ok: true };
      }
    },
    browserCache: {
      async save(value) {
        localMac = structuredClone(value);
        return { ok: true, durable: true };
      }
    }
  };
  const waitFor = async (check, stage, timeout = 8000) => {
    const until = Date.now() + timeout;
    while (!check()) {
      if (Date.now() > until || errors.length) {
        const info = {
          views,
          mac: mac?.sync.current,
          macError: mac?.sync.error,
          phone: phone?.syncState,
          phoneError: phone?.cloudSyncIssue,
          commits,
          errors,
          trace: trace.slice(-22)
        };
        assert.fail(stage + ' ' + JSON.stringify(info));
      }
      await delay(10);
    }
  };
  const syncedMac = () => mac?.sync.current.status === 'synced';
  const synced = () => syncedMac() && phone?.ready && phone.syncState === 'synced';
  const contains = (value, name) => value?.transactions.some((row) => row.description === name);
  const recordOnPhone = async (description) => {
    const result = await phone.submitManualTransaction({ ...expense, description });
    assert.equal(result.ok, true, JSON.stringify(result.errors));
  };
  const commitMac = async (result) => {
    assert.equal(result.ok, true);
    const next = mac.setWorkbook(result.workbook);
    const saved = await mac.scheduleWorkbookSave(next);
    assert.equal(saved.ok, true);
  };
  const recordOnMac = (description, transactionId, amount = expense.amount) =>
    commitMac(
      submitManualTransactionCommand(
        mac.workbook,
        { ...expense, description, transactionId, amount },
        {
          transactionBuilderServices: { createId: (prefix) => prefix + '_' + randomUUID() }
        }
      )
    );
  const convergeWhere = async (ready, names) => {
    await waitFor(
      () =>
        synced() &&
        ready(mac.workbook) &&
        ready(phone.workbook) &&
        names.every((name) => contains(mac.workbook, name) && contains(phone.workbook, name)),
      names.join(', ')
    );
    const durable = await sqlite.loadActive();
    assert.equal(durable.cloudDirty, false);
    assert.equal(durable.cloudBase.revision, metadata.revision);
    assert.equal(
      providers.readCloudWorkbookSyncState(macCache, owner, workbookId).baseRevision,
      metadata.revision
    );
    const remote = await controller.downloadWorkbook({ workbookId, expectedAccountId: owner });
    const copies = [phone.workbook, mac.workbook, durable.workbook, localMac, remote.workbook];
    for (const value of copies) {
      for (const name of names) {
        assert.equal(value.transactions.filter((row) => row.description === name).length, 1, name);
      }
    }
    return copies;
  };
  const converge = (...names) => convergeWhere(() => true, names);

  let closeMac, closePhone;
  try {
    const seed = await controller.uploadWorkbook({
      workbook,
      expectedRevision: null,
      expectedAccountId: owner
    });
    assert.equal(seed.ok, true);
    const base = (await controller.downloadWorkbook({ workbookId, expectedAccountId: owner }))
      .workbook;
    providers.writeCloudWorkbookSyncState(macCache, owner, workbookId, {
      revision: 1,
      baseRevision: 1,
      baseWorkbook: base
    });
    await sqlite.saveActive(base, {
      cloudDirty: false,
      cloudLink: { ownerId: owner, revision: 1, conflict: false },
      cloudBase: { ownerId: owner, revision: 1, workbook: base }
    });
    providers.installTransport((payload) => transport('phone', payload));
    closeMac = providers.mountMac(base, ports, macCache, (value) => {
      mac = value;
    });
    closePhone = providers.mountPhone((value) => {
      phone = value;
    });
    await waitFor(synced, 'Opening both clients');
    await recordOnPhone('Phone fare');
    await converge('Phone fare');
    // Simulate a relaunch with a linked file from the previous revision
    // while the independent, durable anchor is already up to date. Neither a
    // manual sync nor reopening with autosave may publish the stale copy.
    const phoneId = phone.workbook.transactions.find((tx) => tx.description === 'Phone fare').id;
    for (const auto of [false, true]) {
      closeMac();
      closeMac = undefined;
      mac = undefined;
      localMac = structuredClone(base);
      providers.writeCloudWorkbookAutoSyncPreference(macCache, owner, workbookId, auto);
      closeMac = providers.mountMac(localMac, ports, macCache, (value) => {
        mac = value;
      });
      await waitFor(() => mac?.sync.current.linked, 'Reopening the older file');
      if (!auto) {
        assert.equal(contains(mac.workbook, 'Phone fare'), false);
        const result = await mac.executeSync('upload');
        assert.equal(result.ok, true, result.error);
      }
      const copies = await converge('Phone fare');
      for (const value of copies) {
        assert.equal(value.transactions.find((tx) => tx.description === 'Phone fare').id, phoneId);
      }
      assert.equal(metadata.revision, 2);
    }
    const cleanSync = await mac.executeSync('upload');
    assert.equal(cleanSync.ok, true, cleanSync.error);
    await converge('Phone fare');
    assert.equal(metadata.revision, 2);
    console.log(
      'PASS  Older Mac file after restart and repeated Sync Now kept the phone entry with no write'
    );
    await recordOnMac('Mac fare');
    await converge('Phone fare', 'Mac fare');
    assert.deepEqual(commits, [
      ['mac', 1],
      ['phone', 2],
      ['mac', 3]
    ]);
    if (nativeRequest) {
      console.log(
        'PASS  Both sessions exchange transactions through their Swift stores after cold starts'
      );
      for (const sender of ['phone', 'mac']) {
        const phoneFirst = sender === 'phone';
        const receiver = phoneFirst ? 'mac' : 'phone';
        const record = phoneFirst ? recordOnPhone : recordOnMac;
        const waiting = () =>
          phoneFirst
            ? phone.syncState === 'pending_offline'
            : mac.sync.current.status === 'pending';
        const name = sender + ' waiting';
        const revision = metadata.revision;
        paused.add(sender);
        await record(name);
        await waitFor(
          () => views[sender].pendingCount === 1 && waiting(),
          'Showing pending ' + sender
        );
        assert.equal(contains(phoneFirst ? mac.workbook : phone.workbook, name), false);
        assert.equal(metadata.revision, revision);
        const saved = await sqlite.loadActive();
        assert.equal(saved.cloudBase.revision, revision);
        assert.equal(
          providers.readCloudWorkbookSyncState(macCache, owner, workbookId).baseRevision,
          revision
        );
        paused.delete(sender);
        const event = native(sender, { operation: 'sync' });
        assert.equal(event.sent?.revision, revision + 1);
        deliver(sender);
        deliver(receiver);
        await converge('Phone fare', 'Mac fare', name);
        assert.equal(metadata.revision, revision + 1);
        console.log(
          'PASS  ' +
            sender +
            ' kept the confirmed base while waiting for a native receipt and synced once'
        );
      }
      const additions = ['Phone fare', 'Mac fare', 'phone waiting', 'mac waiting'];
      for (const [first, short] of [
        ['mac', 2],
        ['phone', 2],
        ['mac', 1],
        ['phone', 1]
      ]) {
        const second = first === 'mac' ? 'phone' : 'mac';
        const base = metadata.revision;
        paused.add(first);
        paused.add(second);
        const longer = short === 1 ? 3 : short;
        for (let number = 1; number <= longer; number += 1) {
          const entry = ' at ' + base + ' edit ' + number;
          if (first !== 'phone' || number <= short) {
            additions.push('Mobile' + entry);
            await recordOnPhone('Mobile' + entry);
          }
          if (first !== 'mac' || number <= short) {
            additions.push('Desktop' + entry);
            await recordOnMac('Desktop' + entry);
          }
          await waitFor(
            () =>
              ['mac', 'phone'].every(
                (d) =>
                  views[d].pendingCount === 1 &&
                  views[d].workbooks[0]?.revision ===
                    base + (d === first ? Math.min(short, number) : number)
              ) &&
              mac.sync.current.status === 'pending' &&
              phone.syncState === 'pending_offline',
            'Both queues before ' + first + ' reconnect'
          );
          assert.equal(metadata.revision, base);
        }
        // For unequal queues, shut down the client with the most changes.
        // The other device commits first while that editor isn't running.
        if (short === 1) {
          if (second === 'mac') {
            closeMac();
            closeMac = undefined;
            mac = undefined;
          } else {
            closePhone();
            closePhone = undefined;
            phone = undefined;
          }
          await delay(60);
        }
        paused.delete(first);
        const winner = native(first, { operation: 'sync' });
        assert.equal(winner.sent?.revision, base + short);
        deliver(first);
        await waitFor(
          first === 'mac' ? syncedMac : () => phone.syncState === 'synced',
          'First receipt'
        );
        paused.delete(second);
        const result = native(second, { operation: 'sync' });
        assert.equal(result.sent, undefined);
        assert.equal(result.listing.workbooks[0].conflict, true);
        if (short === 1) {
          if (second === 'mac') {
            closeMac = providers.mountMac(localMac, ports, macCache, (value) => {
              mac = value;
            });
          } else {
            closePhone = providers.mountPhone((value) => {
              phone = value;
            });
          }
        } else {
          deliver(second);
        }
        await converge(...additions);
        assert.equal(metadata.revision, base + short + 1);
        console.log(
          'PASS  ' + short + ' and ' + longer + ' concurrent edits, first reconnected ' + first
        );
      }
      // Two different versions of one ID must never become two charges.
      // Repeat with the device that removed the row reconnecting first and last.
      for (const [first, removing] of [
        ['mac', null],
        ['phone', null],
        ['mac', 'mac'],
        ['phone', 'mac'],
        ['phone', 'phone'],
        ['mac', 'phone']
      ]) {
        const second = first === 'mac' ? 'phone' : 'mac';
        const base = metadata.revision;
        const original = additions.shift();
        const transactionId = mac.workbook.transactions.find(
          (row) => row.description === original
        ).id;
        const getRows = (value) => value.transactions.filter((row) => row.id === transactionId);
        const macName = 'Mac change ' + base;
        const phoneName = 'Phone change ' + base;
        paused.add(first);
        paused.add(second);
        const phoneEdit =
          removing === 'phone'
            ? await phone.deleteTransaction(transactionId, phone.workbook)
            : await phone.updateManualTransaction(
                { ...expense, transactionId, description: phoneName, amount: base + 100.25 },
                phone.workbook
              );
        assert.equal(phoneEdit.ok, true, JSON.stringify(phoneEdit.errors));
        if (removing === 'mac')
          await commitMac(deleteLedgerTransactionCommand(mac.workbook, transactionId));
        else await recordOnMac(macName, transactionId, base + 200.75);
        await waitFor(
          () =>
            views.mac.pendingCount === 1 &&
            views.phone.pendingCount === 1 &&
            mac.sync.current.status === 'pending' &&
            phone.syncState === 'pending_offline',
          'Independent versions waiting'
        );
        assert.deepEqual(
          getRows(mac.workbook).map((row) => row.description),
          removing === 'mac' ? [] : [macName]
        );
        assert.deepEqual(
          getRows(phone.workbook).map((row) => row.description),
          removing === 'phone' ? [] : [phoneName]
        );
        // Retain the actual expected postings, including the distinct amounts,
        // before either client can see the other client's edit.
        const expectedRows = JSON.parse(
          JSON.stringify(getRows(second === 'mac' ? mac.workbook : phone.workbook))
        );
        paused.delete(first);
        assert.equal(native(first, { operation: 'sync' }).sent?.revision, base + 1);
        deliver(first);
        await waitFor(
          first === 'mac' ? syncedMac : () => phone.syncState === 'synced',
          'First change accepted'
        );
        paused.delete(second);
        assert.equal(native(second, { operation: 'sync' }).listing.workbooks[0].conflict, true);
        deliver(second);
        const expected = second === removing ? [] : [second === 'mac' ? macName : phoneName];
        additions.push(...expected);
        // An absence cannot be established by looking only at surviving names.
        const copies = await convergeWhere(
          (value) => getRows(value).length === expected.length,
          additions
        );
        for (const value of copies) {
          assert.deepEqual(JSON.parse(JSON.stringify(getRows(value))), expectedRows);
          assert.equal(contains(value, original), false);
          assert.equal(contains(value, first === 'mac' ? macName : phoneName), false);
        }
        assert.equal(metadata.revision, base + 2);
        console.log(
          'PASS  Same transaction, ' +
            (removing ? removing + ' removed and the other edited' : 'both edited') +
            ', ' +
            first +
            ' reconnected first'
        );
      }
      // Suppress every push and run the real foreground timers. The scratch
      // Swift processes can only exchange data when the app asks them to.
      quietHost = isolatedMacHost((payload) => transport('mac', payload), macEvents);
      const initial = await quietHost.initialize();
      assert.equal(initial.user?.id, owner);
      assert.equal(
        initial.workbooks.find((row) => row.id === workbookId)?.revision,
        metadata.revision
      );
      await waitFor(synced, 'Opening Mac host without notifications');
      const beforeQuiet = metadata.revision;
      providers.lifecycle('background');
      const sleepStart = trace.length;
      await recordOnMac('While phone is asleep');
      await waitFor(
        () => metadata.revision === beforeQuiet + 1 && syncedMac(),
        'Mac save in background'
      );
      await delay(10500);
      assert.equal(contains(phone.workbook, 'While phone is asleep'), false);
      assert.equal(
        trace.slice(sleepStart).some(([side, op]) => side === 'phone' && op === 'sync'),
        false
      );
      providers.lifecycle('active');
      await converge(...additions, 'While phone is asleep');
      assert.equal(metadata.revision, beforeQuiet + 1);
      console.log(
        'PASS  Background iPhone skipped polling and recovered the missed Mac edit on return'
      );
      for (const receiver of ['mac', 'phone']) {
        const before = metadata.revision;
        const label = 'Missed ' + receiver + ' notification';
        const firstRequest = trace.length;
        await (receiver === 'mac' ? recordOnPhone : recordOnMac)(label);
        // Wait for the open screens before reading any saved copy. A manual
        // download in the test would mask a broken automatic refresh.
        await waitFor(
          () => synced() && contains(mac.workbook, label) && contains(phone.workbook, label),
          label,
          18000
        );
        assert.ok(
          trace
            .slice(firstRequest)
            .some(
              ([side, op, , revision, refresh]) =>
                side === receiver &&
                revision === before + 1 &&
                (receiver === 'mac' ? op === 'list' && refresh === true : op === 'sync')
            )
        );
        additions.push(label);
        await converge(...additions, 'While phone is asleep');
        assert.equal(metadata.revision, before + 1);
        console.log(
          'PASS  ' + receiver + ' discovered the other edit with no push or manual refresh'
        );
      }
      assert.deepEqual(missedNotifications, ['phone', 'mac', 'phone']);
      assert.deepEqual(errors, []);
      return;
    }
    console.log(
      'PASS  Mac and iPhone providers autosave and accept duplicate notifications without repeating a write'
    );

    const gate = { device: 'mac', release: Promise.withResolvers() };
    held = gate;
    await recordOnMac('Held Mac edit');
    await waitFor(() => !held, 'Waiting for Mac write');
    await recordOnMac('Newer Mac edit');
    await recordOnPhone('Overlapping phone edit');
    await waitFor(() => metadata.revision === 4, 'Faster phone write');
    gate.release.resolve();
    await converge(
      'Held Mac edit',
      'Newer Mac edit',
      'Overlapping phone edit',
      'Phone fare',
      'Mac fare'
    );
    assert.equal(metadata.revision, 5);
    console.log(
      'PASS  Phone write overtakes Mac upload and both open workbooks keep all three edits'
    );

    const mobileGate = { device: 'phone', release: Promise.withResolvers() };
    held = mobileGate;
    await recordOnPhone('Held phone edit');
    await waitFor(() => !held, 'Waiting for iPhone write');
    await recordOnPhone('Newer phone edit');
    await recordOnMac('Overlapping Mac edit');
    await waitFor(() => metadata.revision === 6, 'Faster Mac write');
    mobileGate.release.resolve();
    await converge(
      'Held Mac edit',
      'Newer Mac edit',
      'Overlapping phone edit',
      'Held phone edit',
      'Newer phone edit',
      'Overlapping Mac edit'
    );
    assert.equal(metadata.revision, 7);
    console.log('PASS  Mac write overtakes iPhone upload and all three edits survive');

    isolatedPhone = true;
    providers.reachability(false);
    await recordOnPhone('Offline taxi');
    await recordOnPhone('Offline groceries');
    providers.lifecycle('background');
    await waitFor(() => phone.syncState === 'pending_offline', 'Pending on iPhone');
    assert.equal((await sqlite.loadActive()).cloudDirty, true);
    closePhone();
    closePhone = undefined;
    await delay(50);
    phone = undefined;
    await recordOnMac('Mac while away');
    await waitFor(() => metadata.revision === 8, 'Mac save while phone is closed');
    isolatedPhone = false;
    providers.lifecycle('active');
    closePhone = providers.mountPhone((value) => {
      phone = value;
    });
    await converge('Mac while away', 'Offline taxi', 'Offline groceries');
    providers.reachability(true);
    providers.reachability(true);
    providers.lifecycle('active');
    await delay(1250);
    assert.equal(metadata.revision, 9);
    assert.deepEqual(errors, []);
    console.log(
      'PASS  A restarted phone session recovered offline entries and a concurrent Mac change exactly once'
    );

    assert.equal((await phone.setCloudAutosaveEnabled(false)).ok, true);
    await waitFor(() => phone.syncState === 'autosave_off', 'Pause iPhone autosave');
    await recordOnPhone('Paused iPhone entry');
    await recordOnMac('Mac while paused');
    await waitFor(
      () => metadata.revision === 10 && syncedMac(),
      'Save while phone autosave is off'
    );
    providers.lifecycle('background');
    providers.lifecycle('active');
    await delay(650);
    assert.equal(phone.syncState, 'autosave_off');
    assert.equal(contains(phone.workbook, 'Mac while paused'), false);
    assert.equal(contains(mac.workbook, 'Paused iPhone entry'), false);
    assert.equal(metadata.revision, 10);
    assert.equal((await phone.setCloudAutosaveEnabled(true)).ok, true);
    await converge('Paused iPhone entry', 'Mac while paused', 'Offline groceries');
    assert.equal(metadata.revision, 11);
    console.log('PASS  Pausing iPhone autosave kept changes local until explicit reactivation');

    const reviewed = phone.workbook;
    const fare = reviewed.transactions.find((tx) => tx.description === 'Phone fare');
    await recordOnMac('Mac during iPhone review');
    await converge('Mac during iPhone review', 'Phone fare');
    const stale = await phone.deleteTransaction(fare.id, reviewed);
    assert.equal(stale.status, 'context_error');
    assert.equal(contains((await sqlite.loadActive()).workbook, 'Phone fare'), true);
    await delay(1050);
    assert.equal(metadata.revision, 12);
    assert.deepEqual(errors, []);
    console.log('PASS  An old phone review cannot delete a transaction after a Mac update');
  } finally {
    stopped = true;
    quietHost?.dispose();
    closePhone?.();
    closeMac?.();
    await delay(40);
    providers.closeDatabase();
  }
}
