// Runs both production codecs, cloud clients and merge implementations. The
// only transport is an in-memory private library. No tokens or Apple ID needed.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import {
  deleteLedgerTransactionCommand,
  mergeWorkbookSnapshots,
  submitManualTransactionCommand
} from '@cavalry/finance-core';
import macBridge from '../apps/desktop/src/host/cloud-workbook-controller.cjs';
import { verifyWorkspaceChanges } from './apple-sync/verify-workspace-changes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const native = process.argv.includes('--native');
const ios = path.resolve(
  process.argv.slice(2).find((arg) => !arg.startsWith('--')) ||
    path.join(root, '../Cavalry-Mobile/cavalry-ios')
);
const owner = 'isolated-test-owner';

async function verifySharedFinanceSource() {
  const desktop = path.join(root, 'packages/finance-core/src');
  const phone = path.join(ios, 'src/vendor/finance-core');
  const sources = async (dir) =>
    (await readdir(dir, { recursive: true })).filter((name) => name.endsWith('.js')).sort();
  const reference = await sources(desktop);
  assert.deepEqual(
    await sources(phone),
    reference,
    'Shared finance file list differs between platforms'
  );
  for (const source of reference) {
    const original = await readFile(path.join(desktop, source));
    const snapshot = await readFile(path.join(phone, source));
    assert(original.equals(snapshot), 'iOS finance snapshot differs from Mac in ' + source);
  }
  console.log('PASS  All ' + reference.length + ' finance modules match across Mac and iPhone');
}

async function bundleMobile() {
  const scratch = await mkdtemp(path.join(tmpdir(), 'cavalry-apple-sync-'));
  try {
    const outfile = path.join(scratch, 'phone.mjs');
    const shim = path.join(scratch, 'test-transport.mjs');
    await writeFile(
      shim,
      `
      let route;
      export function installTransport(handler) { route = handler; }
      export function requestCavalryCloudKit(payload) { return route(payload); }
      export function addCavalryCloudKitListener() { throw new Error('Unexpected native listener'); }
    `
    );
    await build({
      stdin: {
        contents: `
          export { installTransport } from 'cavalry-cloudkit';
          export { billingAction } from './features/bills/billPayment';
          export { buildBillsOccurrenceRows, buildBillsOccurrenceModels } from './features/bills/billsOccurrenceModel';
          export { agendaTotals } from './features/bills/billsAgenda';
          export { developmentWorkbook } from './testing/fixtures/workbook';
          export { portableWorkbookCodec } from './engine/adapters/PortableWorkbookCodec';
          export { CoreFinanceEngine } from './engine/adapters/CoreFinanceEngine';
          export { CavalryCloudKitClient } from './platform/cloud/CavalryCloudKitClient';
          export { CloudKitCloudSnapshotRepository } from './platform/cloud/CloudKitCloudSnapshotRepository';
          export { mergeWorkbookSnapshots, buildAccountBalanceSummary, buildBudgetSummary } from './vendor/finance-core/index.js';
        `,
        resolveDir: path.join(ios, 'src')
      },
      alias: { 'cavalry-cloudkit': shim, 'expo-crypto': 'node:crypto' },
      bundle: true,
      platform: 'node',
      format: 'esm',
      outfile
    });
    return await import(pathToFileURL(outfile).href);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function isolatedLibrary() {
  const rows = new Map();
  return {
    snapshots: [],
    saveRequests: 0,
    online: true,
    malformed: null,
    async request(payload) {
      if (payload.expectedAccountId !== owner)
        return { ok: false, code: 'icloud_account_changed', error: 'Account changed' };
      if (!this.online)
        return { ok: false, code: 'cloud_upload_failed', error: 'Offline', retryable: true };
      const { workbookId: id, operation } = payload;
      const current = rows.get(id);
      if (operation === 'list')
        return {
          ok: true,
          workbooks: Array.from(rows.values(), (row) => row.metadata),
          pendingCount: 0
        };
      if (operation === 'download') {
        if (this.malformed) return { ok: true, workbook: this.malformed(current) };
        return current
          ? { ok: true, workbook: current }
          : { ok: false, code: 'cloud_workbook_not_found', error: 'Missing record' };
      }
      if (operation !== 'save') throw new Error(`Unexpected operation ${operation}`);
      this.saveRequests += 1;
      const revision = current?.metadata.revision ?? null;
      if (payload.expectedRevision !== revision)
        return {
          ok: false,
          code: 'workbook_revision_conflict',
          error: 'A newer version exists',
          conflict: true
        };
      const { name, year, currency, updatedAt, portableHtml } = payload;
      const metadata = {
        id,
        name,
        year,
        currency,
        updatedAt,
        revision: (revision ?? 0) + 1,
        inCloud: true
      };
      rows.set(id, { metadata, portableHtml });
      if (native && this.snapshots.length < 2) this.snapshots.push({ metadata, portableHtml });
      return { ok: true, metadata, pending: false };
    }
  };
}

function success(result) {
  assert.equal(result.ok, true, result.error || JSON.stringify(result.errors || result.conflicts));
  return result.data ?? result;
}

await verifySharedFinanceSource();
const mobile = await bundleMobile();
const transport = isolatedLibrary();
mobile.installTransport((payload) => transport.request(payload));
const engine = new mobile.CoreFinanceEngine();
const client = new mobile.CavalryCloudKitClient();
const phone = new mobile.CloudKitCloudSnapshotRepository(
  client,
  mobile.portableWorkbookCodec,
  owner
);
const mac = macBridge.createCloudWorkbookController({ cloudKit: transport });
const workbookId = 'interop.' + randomUUID();
const fixture = {
  ...structuredClone(mobile.developmentWorkbook),
  id: workbookId,
  name: 'Apple sync · Café 🧾'
};
const sheet = fixture.sheets[0];
sheet.budgetLineItems.push({
  ...sheet.budgetLineItems[0],
  id: 'manual.plan',
  name: 'One-off electricity deposit',
  planned: 275.25,
  kind: 'manual',
  recurringItemId: '',
  isRecurringBill: false,
  frequency: 'One-time',
  note: 'A single deposit'
});
const readMac = () => mac.downloadWorkbook({ workbookId, expectedAccountId: owner });
const saveMac = (workbook, expectedRevision) =>
  mac.uploadWorkbook({ workbook, expectedRevision, expectedAccountId: owner });
const readPhone = () => phone.downloadLatest(workbookId);
const savePhone = (workbook, expectedRevision) =>
  phone.saveSnapshot({ workbook, expectedRevision });
const expense = {
  template: 'expense_paid',
  amount: 275.12,
  currency: 'PHP',
  date: '2026-08-09',
  description: 'iPhone · transit',
  categoryId: 'category_general',
  primaryAccountId: 'account_cash'
};
function verifyCollections(workbook) {
  assert.equal(workbook.name, fixture.name);
  assert.equal(workbook.id, workbookId);
  assert.equal(
    workbook.recurringItems.length,
    fixture.recurringItems.length,
    'One-time plans must stay one-time'
  );
  const manual = workbook.sheets[0].budgetLineItems.find((row) => row.id === 'manual.plan');
  assert.equal(manual.kind, 'manual');
  assert.ok(!manual.recurringItemId && !manual.isRecurringBill);
  assert.equal(manual.planned, 275.25);
  for (const key of ['accounts', 'categories', 'counterparties', 'recurringItems']) {
    assert.deepEqual(
      workbook[key].map((row) => row.id).sort(),
      fixture[key].map((row) => row.id).sort(),
      key
    );
  }
}

assert.equal(success(await saveMac(fixture, null)).metadata.revision, 1);
assert.equal(success(await phone.listWorkbooks()).workbooks[0].id, workbookId);
const base = success(await readPhone()).workbook;
verifyCollections(base);
const mobileEdit = await engine.execute(base, { type: 'create_transaction', payload: expense });
assert.equal(mobileEdit.ok, true);
assert.equal(success(await savePhone(mobileEdit.workbook, 1)).metadata.revision, 2);
const both = success(await readMac()).workbook;
verifyCollections(both);
assert.equal(both.transactions.filter((tx) => tx.description === expense.description).length, 1);
console.log('PASS  Mac → iPhone → Mac with a manual plan, bills and a phone transaction');

// Two edits against the same base. No device may overwrite the other's addition.
transport.online = false;
const local = await engine.execute(both, {
  type: 'create_transaction',
  payload: { ...expense, amount: 31.8, description: 'Offline lunch' }
});
assert.equal(local.ok, true);
assert.equal((await savePhone(local.workbook, 2)).ok, false);
const other = submitManualTransactionCommand(
  both,
  { ...expense, amount: 48.25, description: 'Mac lunch' },
  {
    transactionBuilderServices: { createId: (prefix) => prefix + '_' + randomUUID() }
  }
);
assert.equal(other.ok, true);
transport.online = true;
assert.equal(success(await saveMac(other.workbook, 2)).metadata.revision, 3);
assert.equal((await savePhone(local.workbook, 2)).conflict, true);
const winner = success(await readPhone());
const inputs = {
  base: both,
  local: local.workbook,
  remote: winner.workbook,
  conflictPolicy: 'prefer_local'
};
const merged = success(mobile.mergeWorkbookSnapshots(inputs)).workbook;
assert.deepEqual(mergeWorkbookSnapshots(inputs).workbook, merged);
assert.equal(success(await savePhone(merged, winner.metadata.revision)).metadata.revision, 4);
const reunited = success(await readMac()).workbook;
verifyCollections(reunited);
assert.equal(reunited.transactions.length, both.transactions.length + 2);
for (const name of ['Offline lunch', 'Mac lunch'])
  assert.equal(reunited.transactions.filter((tx) => tx.description === name).length, 1);
assert.equal((await saveMac(other.workbook, 2)).conflict, true);
console.log('PASS  Offline additions, revision races, deterministic merge and stale replay');

const removed = deleteLedgerTransactionCommand(
  reunited,
  reunited.transactions.find((tx) => tx.description === 'Mac lunch').id
);
assert.equal(removed.ok, true);
assert.equal(success(await saveMac(removed.workbook, 4)).metadata.revision, 5);
const afterDelete = success(await readPhone()).workbook;
assert.equal(
  afterDelete.transactions.some((tx) => tx.description === 'Mac lunch'),
  false
);
assert.equal(afterDelete.transactions.filter((tx) => tx.description === 'Offline lunch').length, 1);
assert.equal((await client.forAccount('changed-owner').downloadWorkbook(workbookId)).ok, false);
assert.equal(
  (
    await mac.uploadWorkbook({
      workbook: reunited,
      expectedRevision: 5,
      expectedAccountId: 'changed-owner'
    })
  ).ok,
  false
);
for (const malformed of [
  (current) => ({ ...current, portableHtml: '<html>Corrupted</html>' }),
  (current) => ({ ...current, metadata: { ...current.metadata, id: 'different' } }),
  (current) => ({
    ...current,
    portableHtml: mobile.portableWorkbookCodec.encode({ ...afterDelete, id: 'different' })
  })
]) {
  transport.malformed = malformed;
  assert.equal((await readPhone()).ok, false);
  assert.equal((await readMac()).ok, false);
}
transport.malformed = null;
assert.equal(success(await readMac()).metadata.revision, 5);
assert.equal(success(await readPhone()).metadata.revision, 5);
console.log('PASS  Deletion, owner change, invalid payload and identity checks on both devices');

const endpoints = { mobile, engine, success, readMac, readPhone, saveMac, savePhone };
await verifyWorkspaceChanges(endpoints);

if (process.argv.includes('--large')) {
  const { verifyLargeWorkbook } = await import('./apple-sync/verify-large-workbook.mjs');
  // With --native, send the two large snapshots through the Swift stores too.
  transport.snapshots.length = 0;
  await verifyLargeWorkbook({
    ...endpoints,
    transport,
    expense,
    template: both.transactions.find((row) => row.description === expense.description)
  });
}

if (process.argv.includes('--sessions')) {
  const { verifyActiveSessions } = await import('./apple-sync/verify-active-sessions.mjs');
  await verifyActiveSessions({ ios, owner, fixture, expense, library: isolatedLibrary() });
}

if (native) {
  const { verifyNativeExchange } = await import('./apple-sync/verify-native-exchange.mjs');
  const pair = process.argv.includes('--sessions') || process.argv.includes('--relay');
  await verifyNativeExchange(
    ios,
    transport.snapshots,
    pair
      ? async (nativeRequest) => {
          const { verifyActiveSessions } = await import('./apple-sync/verify-active-sessions.mjs');
          await verifyActiveSessions({ ios, owner, fixture, expense, nativeRequest });
        }
      : undefined
  );
}
