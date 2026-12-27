// Both clients operate on the same isolated workbook using real application commands.
import assert from 'node:assert/strict';
import {
  buildAccountBalanceSummary,
  buildBudgetSummary,
  mergeWorkbookSnapshots,
  renameCategory,
  editBudget,
  submitManualTransactionCommand
} from '@cavalry/finance-core';
import {
  buildBillsRouteBaseModel,
  buildBillsRouteModel
} from '../../apps/desktop/src/renderer/features/recurring/bills-route-model.js';
import { createBudgetController } from '../../apps/desktop/src/renderer/features/budgets/budget-controller.js';

function macPlan(workbook, categoryId, planned) {
  const result = createBudgetController({ currentDate: '2026-09-01' }).handleAction(
    {
      type: 'save-budget',
      payload: {
        sheetId: '',
        categoryId,
        planned,
        createdAt: '2026-09-01',
        rangeStart: '2026-09-01',
        rangeEnd: '2026-09-30'
      }
    },
    { workbook }
  );
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  return result.workbook;
}

export async function verifyWorkspaceChanges({
  mobile,
  engine,
  success,
  readMac,
  readPhone,
  saveMac,
  savePhone
}) {
  const fromPhone = success(await readPhone());
  let active = fromPhone.workbook;
  async function apply(type, payload) {
    const result = await engine.execute(active, { type, payload });
    assert.equal(result.ok, true, type + ' ' + JSON.stringify(result.errors));
    assert.equal(result.changed, true, type);
    active = result.workbook;
    return result.data;
  }
  const { accountId } = await apply('create_account', {
    name: 'New wallet',
    group: 'asset',
    subtype: 'wallet',
    currency: 'PHP',
    openedDate: '2026-08-10',
    openingBalance: 1250,
    note: 'From iPhone'
  });
  const { categoryId, linkedAccountId } = await apply('create_category', {
    name: 'Reading',
    type: 'expense',
    currency: 'PHP',
    description: 'Printed books',
    icon: 'local_cafe',
    color: '#8b6f47',
    postingAccountName: 'Books',
    plannerBucketId: 'bucket_lifestyle'
  });
  const { counterpartyId } = await apply('create_counterparty', {
    name: 'Library Café',
    kind: 'biller',
    note: 'Membership'
  });
  const { recurringItemId } = await apply('create_recurring_item', {
    kind: 'subscription',
    name: 'Library',
    categoryId,
    counterpartyId,
    accountId,
    amount: 312.75,
    currency: 'PHP',
    frequency: 'Monthly',
    anchorDate: '2026-08-31',
    autoRenew: true,
    note: 'Paid by wallet'
  });
  await apply('create_transaction', {
    template: 'transfer',
    amount: 215.25,
    currency: 'PHP',
    date: '2026-08-12',
    description: 'Fund wallet',
    primaryAccountId: 'account_cash',
    secondaryAccountId: accountId
  });
  await apply('update_usd_rate', { usdToBaseRate: 58.26 });
  await apply('rename_workbook', { name: 'Family · 2026' });
  const saved = success(await savePhone(active, fromPhone.metadata.revision));
  const onMac = success(await readMac());
  assert.equal(onMac.metadata.revision, saved.metadata.revision);
  const received = onMac.workbook;
  assert.equal(received.name, 'Family · 2026');
  assert.equal(received.settings.usdToBaseRate, 58.26);
  assert.equal(received.categories.find((row) => row.id === categoryId).name, 'Reading');
  assert.ok(received.accounts.some((row) => row.id === linkedAccountId));
  assert.equal(received.counterparties.find((row) => row.id === counterpartyId).note, 'Membership');
  const rule = received.recurringItems.find((row) => row.id === recurringItemId);
  assert.equal(rule.amount, 312.75);
  assert.equal(rule.accountId, accountId);
  assert.equal(rule.categoryId, categoryId);
  assert.equal(rule.counterpartyId, counterpartyId);
  const cutoff = { asOfDate: '2026-08-31' };
  const macSummary = buildAccountBalanceSummary(received, cutoff);
  assert.deepEqual(macSummary, mobile.buildAccountBalanceSummary(active, cutoff));
  assert.equal(macSummary.accounts.find((row) => row.accountId === accountId).balance, 1465.25);
  console.log(
    'PASS  iPhone → Mac accounts, posting categories, people, subscriptions, transfers, balances and workbook settings'
  );

  const changed = structuredClone(received);
  assert.equal(renameCategory(changed, { categoryId, name: 'Books and reading' }).changed, true);
  const submitted = submitManualTransactionCommand(changed, {
    template: 'expense_paid',
    date: '2026-08-13',
    primaryAccountId: accountId,
    categoryId,
    counterpartyId,
    currency: 'PHP',
    amount: 45.5,
    description: 'Book on the Mac'
  });
  assert.equal(submitted.ok, true, JSON.stringify(submitted.errors));
  success(await saveMac(submitted.workbook, onMac.metadata.revision));
  const roundTrip = success(await readPhone());
  active = roundTrip.workbook;
  assert.equal(active.categories.find((row) => row.id === categoryId).name, 'Books and reading');
  assert.equal(
    mobile
      .buildAccountBalanceSummary(active, cutoff)
      .accounts.find((row) => row.accountId === accountId).balance,
    1419.75
  );
  await apply('save_statement_check', { accountId, date: cutoff.asOfDate, balance: 1419.75 });
  await apply('archive_recurring_item', { recurringItemId });
  success(await savePhone(active, roundTrip.metadata.revision));
  const anchored = success(await readMac());
  const stored = anchored.workbook.accounts.find((row) => row.id === accountId);
  assert.equal(stored.statementChecks[0].date, cutoff.asOfDate);
  assert.equal(
    anchored.workbook.recurringItems.find((row) => row.id === recurringItemId).isActive,
    false
  );
  console.log(
    'PASS  Mac category edit and expense → iPhone statement check and subscription archive → Mac'
  );

  function merge(base, local, remote) {
    const inputs = { base, local, remote, conflictPolicy: 'prefer_local' };
    const merged = success(mobile.mergeWorkbookSnapshots(inputs)).workbook;
    assert.deepEqual(mergeWorkbookSnapshots(inputs).workbook, merged);
    return merged;
  }
  const monthKey = '2026-09';
  const plan = (candidate) => {
    const matches = candidate.sheets.filter((row) => row.monthKey === monthKey);
    assert.equal(
      matches.length,
      1,
      'Devices creating the same month offline must converge on a single budget sheet'
    );
    return matches[0];
  };
  const amounts = (candidate) =>
    Object.fromEntries(
      plan(candidate).budgets.map(({ categoryId, planned }) => [categoryId, planned])
    );
  const remote = macPlan(anchored.workbook, 'category_dining', 1320.45);
  active = success(await readPhone()).workbook;
  await apply('create_budget', { monthKey, categoryId, planned: 725 });
  success(await saveMac(remote, anchored.metadata.revision));
  assert.equal((await savePhone(active, anchored.metadata.revision)).conflict, true);
  const fresh = success(await readPhone());
  const created = merge(anchored.workbook, active, fresh.workbook);
  assert.deepEqual(amounts(created), { category_dining: 1320.45, [categoryId]: 725 });
  success(await savePhone(created, fresh.metadata.revision));
  const current = success(await readMac());
  const macEdit = structuredClone(current.workbook);
  editBudget(macEdit, plan(macEdit).id, 'category_dining', { planned: 1425.25 });
  active = success(await readPhone()).workbook;
  await apply('update_budget', { monthKey, categoryId, planned: 500 });
  success(await saveMac(macEdit, current.metadata.revision));
  const next = success(await readPhone());
  const updated = merge(current.workbook, active, next.workbook);
  assert.deepEqual(amounts(updated), { category_dining: 1425.25, [categoryId]: 500 });
  success(await savePhone(updated, next.metadata.revision));
  const final = success(await readMac()).workbook;
  assert.deepEqual(amounts(final), amounts(updated));
  assert.deepEqual(
    buildBudgetSummary(final, plan(final)),
    mobile.buildBudgetSummary(updated, plan(updated))
  );
  console.log(
    'PASS  Concurrent offline monthly plans and independent changes to two categories in the same month'
  );

  // A January expense limit belongs only to the January for which it was authored.
  const december = success(await readPhone());
  active = december.workbook;
  for (const [year, planned] of [
    [2026, 870],
    [2027, 940]
  ]) {
    await apply('create_budget', { monthKey: `${year}-01`, categoryId, planned });
  }
  success(await savePhone(active, december.metadata.revision));
  const winter = success(await readMac());
  const january = (candidate, year) =>
    candidate.sheets.find((sheet) => sheet.monthKey === `${year}-01`);
  const limit = (candidate, year) =>
    january(candidate, year).budgets.find((row) => row.categoryId === categoryId).planned;
  assert.equal(limit(winter.workbook, 2026), 870);
  assert.equal(limit(winter.workbook, 2027), 940);
  const revised = structuredClone(winter.workbook);
  editBudget(revised, january(revised, 2027).id, categoryId, { planned: 1120.75 });
  success(await saveMac(revised, winter.metadata.revision));
  const receivedWinter = success(await readPhone());
  const receipt = receivedWinter.workbook;
  assert.equal(limit(receipt, 2026), 870);
  assert.equal(limit(receipt, 2027), 1120.75);
  for (const year of [2026, 2027]) {
    assert.deepEqual(
      buildBudgetSummary(revised, january(revised, year)),
      mobile.buildBudgetSummary(receipt, january(receipt, year))
    );
  }
  console.log('PASS  Two different Januaries stay separate after a new-year edit on Mac');

  active = receipt;
  await apply('restore_recurring_item', { recurringItemId });
  const date = '2027-03-01';
  const period = '2027-02';
  const { sheetId } = await apply('start_billing_month', { monthKey: period });
  const phoneBill = (book) =>
    mobile
      .buildBillsOccurrenceRows(
        book,
        book.sheets.find((sheet) => sheet.id === sheetId),
        date
      )
      .find((row) => row.recurringItemId === recurringItemId);
  const request = mobile.billingAction(active, phoneBill(active), date);
  assert.equal(request.type, 'record');
  assert.equal(request.payment.recurringOccurrenceDate, '2027-02-28');
  const macBill = (book) =>
    buildBillsRouteBaseModel(book, { sheetId }, { currentDate: date }).rows.find(
      (row) => row.recurringItemId === recurringItemId
    );

  // Each device can record the same charge before learning about the other.
  // Preserve both, make their numbering stable and let the owner choose a correction.
  const unpaid = structuredClone(active);
  await apply('create_transaction', { ...request.payment, date });
  const phonePayment = active;
  const desktopPayment = submitManualTransactionCommand(structuredClone(unpaid), {
    ...request.payment,
    date,
    description: 'Library paid on Mac'
  });
  assert.equal(desktopPayment.ok, true, JSON.stringify(desktopPayment.errors));
  const entryIds = (row) => row.reconciliation.entries.map((entry) => entry.id);
  let previousIds;
  for (const [local, remote] of [
    [phonePayment, desktopPayment.workbook],
    [desktopPayment.workbook, phonePayment]
  ]) {
    active = merge(unpaid, local, remote);
    const onPhone = phoneBill(active);
    const onMac = macBill(active);
    for (const row of [onPhone, onMac]) {
      assert.equal(row.recordedAmount, 625.5);
      assert.equal(row.excessAmount, 312.75);
      assert.equal(new Set(entryIds(row)).size, 2);
      if (previousIds) assert.deepEqual(entryIds(row), previousIds);
      previousIds = entryIds(row);
    }
    assert.equal(onMac.actions.canPay, false);
    assert.equal(mobile.billingAction(active, onPhone, date), null);
    await apply('delete_transaction', { transactionId: previousIds[1] });
    for (const row of [phoneBill(active), macBill(active)]) {
      assert.equal(row.status, 'Paid');
      assert.equal(row.excessAmount, 0);
      assert.equal(row.recordedAmount, 312.75);
      assert.equal(row.reconciliation.transaction.id, previousIds[0]);
    }
  }
  console.log(
    'PASS  Both offline payments stay visible in either merge order until the user removes one'
  );
  active = unpaid;
  await apply('create_transaction', { ...request.payment, amount: 112.75, date });
  success(await savePhone(active, receivedWinter.metadata.revision));
  const account = success(await readMac());
  const due = macBill(account.workbook);
  assert.equal(due.status, 'Partial');
  assert.equal(due.paymentAmount, 200);
  // A payment toward last month's bill belongs in this month's activity,
  // even before the final installment. Keep the unpaid part in review once.
  const agendaOptions = { status: 'partial', agendaDays: 7 };
  const macAgenda = buildBillsRouteModel(account.workbook, agendaOptions, {
    currentDate: date
  }).agenda;
  const phoneAgenda = mobile.buildBillsOccurrenceModels(active, date, agendaOptions).visible;
  for (const rows of [macAgenda.reviewRows, phoneAgenda.rows]) {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].dueDate, '2027-02-28');
    assert.equal(rows[0].recordedDate, date);
    assert.equal(rows[0].recordedAmount, 112.75);
    assert.equal(rows[0].remainingAmount, 200);
  }
  assert.equal(macAgenda.recordedTotalCopy, '₱112.75');
  assert.deepEqual(mobile.agendaTotals(phoneAgenda.rows, date), {
    recorded: 112.75,
    attention: 200,
    upcoming: 0
  });
  console.log(
    'PASS  Late installments count in the month paid while both agendas show only the unpaid balance due'
  );
  const paid = submitManualTransactionCommand(account.workbook, {
    ...request.payment,
    amount: due.paymentAmount,
    date,
    description: 'Library remainder'
  });
  assert.equal(paid.ok, true, JSON.stringify(paid.errors));
  success(await saveMac(paid.workbook, account.metadata.revision));
  const finished = success(await readPhone()).workbook;
  const settled = phoneBill(finished);
  assert.equal(settled.status, 'Paid');
  assert.equal(settled.excessAmount, 0);
  assert.equal(macBill(finished).excessAmount, 0);
  assert.equal(settled.reconciliation.allocatedAmount, 312.75);
  assert.equal(mobile.billingAction(finished, settled, date), null);
  assert.equal(
    finished.transactions.filter(
      (row) =>
        row.recurringItemId === recurringItemId && row.recurringOccurrenceDate === '2027-02-28'
    ).length,
    2
  );
  console.log(
    'PASS  iPhone records a late partial charge → Mac pays the remainder → iPhone shows paid without a duplicate'
  );
}
