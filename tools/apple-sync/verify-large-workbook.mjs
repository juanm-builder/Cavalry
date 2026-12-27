// Optional size and integrity check. Use the existing fictional ledger's
// balanced purchase as the model so both clients validate every line.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

function purchase(template, index) {
  const date = new Date(Date.UTC(2026, 0, 1 + (index % 335))).toISOString().slice(0, 10);
  const amount = (((index * 337 + 802) % 215000) + 1) / 100;
  return {
    ...template,
    id: 'txn_' + randomUUID(),
    date,
    monthKey: date.slice(0, 7),
    amount,
    baseAmount: amount,
    description: 'Pamasahe sa Makati · 🚉 ' + (index + 1),
    note: 'Café & 雨 <fare> ₱' + amount.toFixed(2),
    lines: template.lines.map((line) => ({
      ...line,
      id: 'line_' + randomUUID(),
      amount,
      baseAmount: amount
    }))
  };
}

export async function verifyLargeWorkbook({
  engine,
  success,
  readMac,
  readPhone,
  saveMac,
  savePhone,
  transport,
  expense,
  template
}) {
  const start = success(await readMac());
  const purchases = Array.from({ length: 20000 }, (_, index) => purchase(template, index));
  const transactions = [...start.workbook.transactions, ...purchases];
  const fromMac = { ...start.workbook, transactions };
  const description = 'Added from iPhone ✓';

  function checkRows(workbook, edited) {
    const rows = new Map(workbook.transactions.map((row) => [row.id, row]));
    assert.equal(rows.size, workbook.transactions.length, 'Duplicate transaction id');
    assert.equal(rows.size, transactions.length + Number(edited));
    for (const purchase of purchases) assert.deepEqual(rows.get(purchase.id), purchase);
    assert.equal(
      workbook.transactions.filter((row) => row.description === description).length,
      Number(edited)
    );
  }

  success(await saveMac(fromMac, start.metadata.revision));
  const received = success(await readPhone());
  checkRows(received.workbook, false);
  const edit = await engine.execute(received.workbook, {
    type: 'create_transaction',
    payload: { ...expense, description }
  });
  assert.equal(edit.ok, true);
  const saved = success(await savePhone(edit.workbook, received.metadata.revision));
  assert.equal(saved.metadata.revision, start.metadata.revision + 2);
  const returned = success(await readMac()).workbook;
  checkRows(returned, true);
  console.log(
    'PASS  Mac → iPhone edit → Mac preserved 20,000 added purchases, 40,000 postings and multilingual notes'
  );

  // Grow the notes beyond the 25 MiB limit. Neither client may send a
  // truncated file or invalidate the previous good snapshot on the relay.
  const oversized = {
    ...returned,
    transactions: returned.transactions.map((row) => ({ ...row, note: '🚉'.repeat(80) }))
  };
  const before = transport.saveRequests;
  for (const save of [saveMac, savePhone]) {
    const rejected = await save(oversized, saved.metadata.revision);
    assert.equal(rejected.ok, false);
    assert.match(rejected.error, /25 MiB/);
    assert.equal(transport.saveRequests, before);
  }
  for (const read of [readMac, readPhone]) {
    const lastGood = success(await read());
    assert.equal(lastGood.metadata.revision, saved.metadata.revision);
    checkRows(lastGood.workbook, true);
  }
  console.log(
    'PASS  Both clients rejected the oversized copy locally and retained the last good revision'
  );
}
