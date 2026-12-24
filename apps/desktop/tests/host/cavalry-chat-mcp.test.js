import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createWorkbook } from '@cavalry/finance-core';
import {
  serializeWorkbookForSave,
  deserializeWorkbookFromFile
} from '@cavalry/finance-core/application/workbook/workbook-persistence-service.js';
import { runChatRequest } from '../../src/renderer/app/use-cavalry-chat.js';
import { commitAssistantCommandResultDurably } from '../../src/renderer/app/assistant-command-commit.js';

const require = createRequire(import.meta.url);
const { createCavalryChatController } = require('../../src/host/cavalry-chat-controller.cjs');
const script = fileURLToPath(
  new URL('../../../../plugins/cavalry/bin/server.cjs', import.meta.url)
);
const context = { name: 'get_workbook_context', arguments: {} };
const overview = { name: 'get_financial_overview', arguments: {} };
const current = {
  _meta: {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'test-client', version: '1' },
    'io.modelcontextprotocol/clientCapabilities': {}
  }
};
const toolOutput = (message) => JSON.parse(message.result.content[0].text);

describe.skipIf(process.platform === 'win32')('Cavalry local MCP subprocess', () => {
  let home, sessionDir, sessionFile, session, server, child, lines, stderr, output;
  let sequence;
  const requests = [];
  let respond;
  function send(message) {
    child.stdin.write(
      (typeof message === 'string' ? message : JSON.stringify({ jsonrpc: '2.0', ...message })) +
        '\n'
    );
  }
  async function read() {
    const { value, done } = await lines.next();
    if (done) throw new Error('MCP server ended before its reply.');
    const message = JSON.parse(value);
    expect(message.jsonrpc).toBe('2.0');
    return message;
  }
  async function request(method, params = {}) {
    const id = sequence++;
    send({ id, method, params });
    const response = await read();
    expect(response.id).toBe(id);
    return response;
  }
  async function init(protocolVersion = '2025-11-25') {
    const hello = await request('initialize', {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'Test', version: '1' }
    });
    expect(hello.result).toMatchObject({
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'cavalry' }
    });
    send({ method: 'notifications/initialized' });
  }
  async function pair() {
    await mkdir(sessionDir, { mode: 0o700 });
    await writeFile(sessionFile, JSON.stringify(session), { mode: 0o600 });
    server = net.createServer((conn) => {
      conn.on('error', () => conn.destroy());
      conn.setEncoding('utf8');
      let frame = '';
      conn.on('data', (chunk) => {
        frame += chunk;
        if (!frame.includes('\n')) return;
        const message = JSON.parse(frame);
        requests.push(message);
        respond(conn, message);
      });
    });
    server.listen(session.socket);
    await once(server, 'listening');
    await chmod(session.socket, 0o600);
  }
  beforeEach(async () => {
    home = await mkdtemp('/tmp/cavalry-mcp-');
    sessionDir = path.join(home, '.cavalry-chat');
    sessionFile = path.join(sessionDir, 'active.json');
    session = { token: 'e'.repeat(64), socket: path.join(sessionDir, '0123456789abcdefabcd.sock') };
    requests.length = 0;
    server = null;
    sequence = 0;
    stderr = '';
    output = '';
    respond = (conn) =>
      conn.end(
        JSON.stringify({ ok: true, result: { workbook_id: 'demo', revision: 'v1' } }) + '\n'
      );
    // No inherited HOME, provider keys or actual desktop session.
    child = spawn(process.execPath, [script], {
      cwd: home,
      env: { HOME: home },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  });
  afterEach(async () => {
    if (child.exitCode === null) {
      const closed = once(child, 'close', { signal: AbortSignal.timeout(2500) });
      child.stdin.end();
      await closed.catch(() => child.kill());
    }
    if (server) server.close();
    await rm(home, { recursive: true, force: true });
    expect(stderr).toBe('');
    expect(output).not.toContain(session.token);
    expect(output).not.toContain(home);
    expect(child.exitCode).toBe(0);
  });

  it.each(['2025-06-18', '2025-11-25'])(
    'negotiates %s and discovers tools while disconnected',
    async (version) => {
      await init(version);
      expect((await request('ping')).result).toEqual({});
      const listing = await request('tools/list');
      expect(listing.result.tools.find((tool) => tool.name === overview.name)).toMatchObject({
        annotations: { readOnlyHint: true }
      });
      expect(listing.result.tools.map((item) => item.name)).toEqual(
        expect.arrayContaining([
          'get_workbook_context',
          'record_transactions',
          'update_transaction',
          'delete_transactions',
          'undo_change'
        ])
      );
      expect(
        listing.result.tools.find((t) => t.name === 'delete_transactions').annotations
      ).toMatchObject({ readOnlyHint: false, destructiveHint: true });
      const offline = await request('tools/call', context);
      expect(offline.result.isError).toBe(true);
      expect(toolOutput(offline)).toMatchObject({ ok: false, error: { code: 'not_connected' } });
      expect(toolOutput(await request('tools/call', overview))).toMatchObject({
        ok: false,
        error: { code: 'not_connected' }
      });
    }
  );

  function serveOverview(workbook_id, reportOverride = {}) {
    const identity = { workbook_id, revision: 'v2', today: '2026-04-09', currency: 'PHP' };
    respond = (conn, { name, args }) => {
      const result =
        name === context.name
          ? {
              ...identity,
              accounts: [{ id: 'cash', name: 'Private account label' }],
              categories: [],
              all_account_totals: { assets: 515, liabilities: 15, net_worth: 500 },
              warnings: []
            }
          : {
              ...identity,
              start_date: args.start_date,
              end_date: args.end_date,
              totals: { income: 1000, spending: 225 },
              coverage: { matched_transactions: 2, excluded_transactions: 0 },
              months: [],
              categories: [],
              budgets: [],
              other_bills: [],
              warnings: [],
              ...reportOverride
            };
      conn.end(JSON.stringify({ ok: true, result }) + '\n');
    };
  }

  async function bundledRead(args = [], input = '') {
    const reader = path.resolve(path.dirname(script), '../skills/cavalry/scripts/read');
    const processHandle = spawn(reader, args, {
      cwd: home,
      env: { HOME: home, PATH: process.env.PATH }
    });
    let stdout = '',
      errors = '';
    processHandle.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    processHandle.stderr.on('data', (chunk) => {
      errors += chunk;
    });
    const finished = once(processHandle, 'close', { signal: AbortSignal.timeout(4000) });
    processHandle.stdin.end(input);
    const [status] = await finished;
    expect(errors).toBe('');
    expect(stdout).not.toContain(session.token);
    expect(stdout).not.toContain(home);
    const reply = JSON.parse(stdout);
    expect(status).toBe(reply.ok ? 0 : 1);
    return reply;
  }

  it('uses the same paired data in a local skill-only chat and never submits edits', async () => {
    await pair();
    serveOverview('personal-test');
    expect((await bundledRead()).result).toMatchObject({
      source: 'live',
      start_date: '2026-01-01'
    });
    const previous = await bundledRead(['get_financial_overview'], '{"year":2025}');
    expect(previous.result.end_date).toBe('2025-12-31');
    for (const name of [
      'record_transactions',
      'update_transaction',
      'apply_financial_actions',
      'undo_change',
      'arbitrary'
    ]) {
      expect((await bundledRead([name], '{}')).error.code).toBe('read_only');
    }
    expect((await bundledRead(['get_workbook_context'], '{"invalid":true}')).error.code).toBe(
      'invalid_arguments'
    );
    expect(requests).toHaveLength(4);
    await rm(sessionFile);
    expect(await bundledRead()).toMatchObject({ ok: false, error: { code: 'not_connected' } });
  });

  it('does not invent coverage when a host returns the wrong range or lacks a verified report', async () => {
    await pair();
    await init();
    for (const mismatch of [
      { start_date: '2026-02-01' },
      { end_date: '2026-03-01' },
      { coverage: null },
      { totals: null }
    ]) {
      serveOverview('personal-test', mismatch);
      const response = toolOutput(await request('tools/call', overview));
      expect(response.error.code).toBe('incomplete_report');
      expect(response).not.toHaveProperty('result');
    }
    expect(
      toolOutput(await request('tools/call', { ...overview, arguments: { year: 2027 } })).error.code
    ).toBe('invalid_year');
    expect(
      toolOutput(await request('tools/call', { ...overview, arguments: { year: 2025.4 } })).error
        .code
    ).toBe('invalid_arguments');
  });

  it('gets a year-to-date review with no prompt parameters, labels demo data and never reuses stale figures', async () => {
    await pair();
    const read = (args) => request('tools/call', { ...current, ...overview, arguments: args });
    for (const [workbook_id, source, args, start_date, end_date] of [
      ['personal-test', 'live', {}, '2026-01-01', '2026-04-09'],
      ['demo_chat_2026', 'demo', { year: 2025 }, '2025-01-01', '2025-12-31']
    ]) {
      serveOverview(workbook_id);
      requests.length = 0;
      const result = toolOutput(await read(args));
      expect(result).toMatchObject({
        ok: true,
        result: {
          source,
          workbook_id,
          revision: 'v2',
          today: '2026-04-09',
          start_date,
          end_date,
          current_position: { as_of: '2026-04-09', assets: 515, liabilities: 15, net_worth: 500 },
          totals: { income: 1000, spending: 225 },
          coverage: { matched_transactions: 2 }
        }
      });
      expect(result.result).not.toHaveProperty('accounts');
      expect(JSON.stringify(result)).not.toContain('Private account label');
      expect(requests.map(({ name, args }) => ({ name, args }))).toEqual([
        { name: context.name, args: {} },
        { name: 'analyze_spending', args: { workbook_id, start_date, end_date } }
      ]);
    }
    await rm(sessionFile);
    const disconnected = toolOutput(await read({}));
    expect(disconnected).toMatchObject({ ok: false, error: { code: 'not_connected' } });
    expect(disconnected).not.toHaveProperty('result');
  });

  it.each([{ workbook_id: 'another' }, { revision: 'v3' }])(
    'rejects a live overview if the report identity changes mid-read (%j)',
    async (reportOverride) => {
      await pair();
      await init();
      serveOverview('personal-test', reportOverride);
      const response = await request('tools/call', overview);
      expect(response.result.isError).toBe(true);
      const body = toolOutput(response);
      expect(body).toMatchObject({ ok: false, error: { code: 'workbook_changed' } });
      expect(body).not.toHaveProperty('result');
      expect(requests.every(({ name }) => [context.name, 'analyze_spending'].includes(name))).toBe(
        true
      );
    }
  );

  async function withDisposableDesktop(run) {
    const today = '2026-12-20';
    const file = path.join(home, 'test-book.html');
    let n = 0;
    const services = {
      createId: (prefix) => prefix + '-' + ++n,
      today: () => today,
      now: () => today + 'T10:30:00Z'
    };
    const workbookRef = { current: createWorkbook({ now: today, currency: 'PHP' }, services) };
    const workbook_id = workbookRef.current.id;
    let chat;
    const commit = (result) =>
      commitAssistantCommandResultDurably({
        result,
        currentWorkbook: workbookRef.current,
        now: services.now,
        async saveWorkbook(candidate) {
          const { html } = serializeWorkbookForSave(candidate, { rejectInvalid: true });
          await writeFile(file, html);
          return { ok: true };
        },
        applyCommandResult: (entry) => entry,
        updateCurrentWorkbook: (workbook) => {
          workbookRef.current = workbook;
        }
      });
    const controller = createCavalryChatController({
      userDataDir: home,
      sessionDir,
      production: true,
      timeoutMs: 2500,
      ipcMain: {
        handle: (_channel, handler) => {
          chat = (message) => handler({}, JSON.parse(JSON.stringify(message)));
        }
      },
      assertTrustedSender: () => true,
      async emit(_channel, event) {
        const response = await runChatRequest(event, {
          companion: { chat },
          workbookRef,
          services,
          commit
        });
        await chat({ action: 'respond', id: event.id, response });
      }
    });
    controller.register();
    const call = async (name, args = {}) =>
      toolOutput(await request('tools/call', { name, arguments: args }));
    const getBook = async () =>
      deserializeWorkbookFromFile(await readFile(file, 'utf8'), { rejectInvalid: true }).workbook;
    const revision = async () => (await call('get_workbook_context')).result.revision;
    try {
      expect(await chat({ action: 'bind', workbookId: workbook_id, enable: true })).toMatchObject({
        connected: true
      });
      await init();
      const reopen = async () => {
        workbookRef.current = await getBook();
        expect(await chat({ action: 'bind', workbookId: workbook_id })).toMatchObject({
          connected: true
        });
      };
      const mutate = async (name, request_id, args) =>
        call(name, { workbook_id, revision: await revision(), request_id, ...args });
      return await run({ workbook_id, today, call, mutate, revision, getBook, reopen });
    } finally {
      await controller.stop();
    }
  }

  it('prefers the original Mac app and never falls back to the preview after disconnect', async () => {
    await pair();
    const preview = await bundledRead(['get_workbook_context']);
    expect(preview.result.workbook_id).toBe('demo');
    requests.length = 0;
    const productionFile = path.join(sessionDir, 'mac.json');
    await withDisposableDesktop(async ({ workbook_id, call }) => {
      const active = JSON.parse(await readFile(productionFile, 'utf8'));
      expect(active.socket).not.toBe(session.socket);
      expect((await call(context.name)).result.workbook_id).toBe(workbook_id);
      expect((await bundledRead([context.name])).result.workbook_id).toBe(workbook_id);
      expect(output).not.toContain(active.token);
      expect(requests).toHaveLength(0);
    });
    expect(JSON.parse(await readFile(productionFile, 'utf8'))).toEqual({});
    expect(JSON.parse(await readFile(sessionFile, 'utf8'))).toEqual(session);
    expect(server.listening).toBe(true);
    for (const reply of [
      toolOutput(await request('tools/call', context)),
      await bundledRead([context.name])
    ])
      expect(reply).toMatchObject({ ok: false, error: { code: 'not_connected' } });
    expect(requests).toHaveLength(0);
  });

  it('runs the full local path from MCP through the desktop command and back, with a disposable workbook', async () => {
    await withDisposableDesktop(async ({ workbook_id, today, call, revision, getBook }) => {
      const actions = await call('list_financial_actions', {
        workbook_id,
        names: ['create_category']
      });
      expect(actions.result.actions[0].name).toBe('create_category');
      const setup = await call('apply_financial_actions', {
        workbook_id,
        revision: await revision(),
        request_id: 'setup',
        actions: [{ name: 'create_category', arguments: { name: 'Meals', type: 'expense' } }]
      });
      expect(setup).toMatchObject({ ok: true, result: { status: 'saved' } });
      const args = {
        workbook_id,
        revision: await revision(),
        request_id: 'purchase',
        entries: [
          {
            source: 'receipt',
            date: today,
            description: 'Lunch',
            amount: 125,
            category: 'Meals',
            primaryAccount: 'Cash',
            template: 'expense_paid',
            note: 'Only on this Mac'
          }
        ]
      };
      const created = await call('record_transactions', args);
      expect(created).toMatchObject({
        ok: true,
        result: { status: 'saved', changed: true, replayed: false }
      });
      expect((await getBook()).transactions).toHaveLength(1);
      expect((await call('record_transactions', args)).result.replayed).toBe(true);
      const found = await call('find_transactions', { workbook_id, query: 'Lunch' });
      const transactionId = found.result.transactions[0].id;
      expect(JSON.stringify(found)).not.toContain('Only on this Mac');
      const correction = await call('update_transaction', {
        workbook_id,
        revision: found.result.revision,
        request_id: 'correction',
        transactionId,
        amount: 150
      });
      expect(correction.result.status).toBe('saved');
      expect((await getBook()).transactions[0].amount).toBe(150);
      const analysis = await call('analyze_spending', {
        workbook_id,
        start_date: '2026-12-01',
        end_date: today
      });
      expect(analysis.result.coverage.matched_transactions).toBe(1);
      const live = await call(overview.name);
      expect(live).toMatchObject({
        ok: true,
        result: {
          workbook_id,
          revision: analysis.result.revision,
          source: 'live',
          start_date: '2026-01-01',
          end_date: today,
          coverage: { matched_transactions: 1 },
          totals: { spending: 150 }
        }
      });
      const history = await call('get_change_history', { workbook_id });
      expect(history.result.runs).toHaveLength(3);
      const undo = await call('undo_change', {
        workbook_id,
        revision: await revision(),
        request_id: 'undo',
        revision_id: correction.result.revision_ids[0]
      });
      expect(undo.result.status).toBe('saved');
      expect((await getBook()).transactions[0].amount).toBe(125);
      const dated = await call(context.name, { as_of_date: '2026-12-19', include_archived: true });
      expect(dated.result).toMatchObject({
        as_of: '2026-12-19',
        all_account_totals: { net_worth: 0 }
      });
      const matches = await call('find_transactions', {
        workbook_id,
        amount: 125,
        currency: 'PHP',
        kind: 'purchase',
        transaction_id: transactionId
      });
      expect(matches.result).toMatchObject({
        matched: 1,
        matched_transaction_totals: { spending: 125 }
      });
      const removal = {
        workbook_id,
        revision: matches.result.revision,
        request_id: 'removal',
        transactionIds: [transactionId]
      };
      const denied = await bundledRead(['delete_transactions'], JSON.stringify(removal));
      expect(denied.ok).toBe(false);
      expect((await getBook()).transactions).toHaveLength(1);
      const deleted = await call('delete_transactions', removal);
      expect(deleted).toMatchObject({
        ok: true,
        result: {
          status: 'saved',
          transactions: [{ transactionId, operation: 'delete_transaction' }]
        }
      });
      expect((await getBook()).transactions).toHaveLength(0);
      expect((await call('delete_transactions', removal)).result.replayed).toBe(true);
      expect(
        (await call('find_transactions', { workbook_id, transaction_id: transactionId })).result
          .matched
      ).toBe(0);
      expect((await call(overview.name)).result.coverage.matched_transactions).toBe(0);
      expect(
        (
          await call('undo_change', {
            workbook_id,
            revision: await revision(),
            request_id: 'bring-back',
            revision_id: deleted.result.revision_ids[0]
          })
        ).result.status
      ).toBe('saved');
      expect((await getBook()).transactions[0]).toMatchObject({ id: transactionId, amount: 125 });
      expect((await call(overview.name)).result.position_at_end.net_worth).toBe(-125);
      expect(output).not.toContain('Only on this Mac');
      const memo = await call('read_record_memo', {
        workbook_id,
        kind: 'transaction',
        recordId: transactionId
      });
      expect(memo).toMatchObject({
        ok: true,
        result: { memo: 'Only on this Mac', revision: await revision(), masked: false }
      });
    });
  });

  it('filters, edits and removes split bill payments over MCP, then recovers allocations after reopening', async () => {
    await withDisposableDesktop(async ({ workbook_id, today, call, mutate, getBook, reopen }) => {
      const setup = await mutate('apply_financial_actions', 'setup', {
        actions: [
          { name: 'create_category', arguments: { name: 'Meals', type: 'expense' } },
          {
            name: 'create_bill',
            arguments: {
              name: 'Lunch plan',
              kind: 'subscription',
              category: 'Meals',
              account: 'Cash',
              dueDate: today,
              amount: 125
            }
          }
        ]
      });
      expect(setup).toMatchObject({ ok: true, result: { status: 'saved' } });
      const bill = async () =>
        (
          await call('list_financial_actions', {
            workbook_id,
            names: ['reconcile_bill'],
            month: today.slice(0, 7)
          })
        ).result.occurrences.items[0];
      const recurringItemId = (await bill()).bill;
      const split = (amount) => [
        { category: 'Meals', amount },
        { category: 'General', amount: 25 }
      ];
      const purchase = {
        template: 'expense_paid',
        description: 'Lunch plan',
        date: today,
        amount: 125,
        primaryAccount: 'Cash',
        categorySplits: split(100),
        recurringItemId,
        recurringOccurrenceDate: today,
        note: 'Private lunch memo'
      };
      const created = await mutate('record_transactions', 'lunch', { entries: [purchase] });
      expect(created).toMatchObject({
        ok: true,
        result: {
          status: 'saved',
          transactions: [{ recurringItemId, recurringOccurrenceDate: today }]
        }
      });
      const transactionId = created.result.transactions[0].transactionId;
      await reopen();
      const find = async (args) =>
        (await call('find_transactions', { workbook_id, ...args })).result;
      const filters = { recurring_item_id: recurringItemId, linked: true, split: true };
      const found = await find(filters);
      expect(found).toMatchObject({
        matched: 1,
        transactions: [
          {
            id: transactionId,
            recurringItemId,
            recurringOccurrenceDate: today,
            categorySplits: [{ amount: 100 }, { amount: 25 }],
            recurringReconciliations: [{ decision: 'matched', allocatedBaseAmount: 125 }]
          }
        ]
      });
      const category_id = found.transactions[0].categorySplits[1].category;
      expect(await find({ ...filters, category_id })).toMatchObject({
        matched: 1,
        matched_category_spending: 25,
        matched_transaction_totals: { spending: 125 }
      });
      for (const args of [{ split: false }, { linked: false }, { recurring_item_id: 'different' }])
        expect((await find(args)).matched).toBe(0);
      expect(await bill()).toMatchObject({ status: 'Paid', remaining: 0 });
      const before = await getBook();
      const invalid = await mutate('update_transaction', 'mismatch', {
        transactionId,
        amount: 100
      });
      expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_category_splits' } });
      expect(await getBook()).toEqual(before);
      const edited = await mutate('update_transaction', 'smaller', {
        transactionId,
        amount: 100,
        categorySplits: split(75)
      });
      expect(edited).toMatchObject({ ok: true, result: { status: 'saved' } });
      await reopen();
      expect(await bill()).toMatchObject({ status: 'Partial', remaining: 25 });
      expect(await find(filters)).toMatchObject({
        matched: 1,
        transactions: [
          {
            id: transactionId,
            amount: 100,
            categorySplits: [{ amount: 75 }, { amount: 25 }],
            recurringReconciliations: [{ decision: 'matched', allocatedBaseAmount: 100 }]
          }
        ]
      });
      const removed = await mutate('delete_transactions', 'remove', {
        transactionIds: [transactionId]
      });
      expect(removed).toMatchObject({
        ok: true,
        result: { status: 'saved', transactions: [{ transactionId, removedReconciliations: 1 }] }
      });
      await reopen();
      expect((await getBook()).recurringReconciliations).toEqual([]);
      expect((await find(filters)).matched).toBe(0);
      for (const [operation, amount] of [
        [removed, 100],
        [edited, 125]
      ]) {
        expect(operation.result.revision_ids).toHaveLength(1);
        const recovered = await mutate('undo_change', 'undo-' + amount, {
          revision_id: operation.result.revision_ids[0]
        });
        expect(recovered).toMatchObject({ ok: true, result: { status: 'saved' } });
        await reopen();
        expect((await getBook()).transactions).toMatchObject([
          { id: transactionId, amount, note: 'Private lunch memo', recurringItemId }
        ]);
        expect((await getBook()).recurringReconciliations).toMatchObject([
          { transactionId, decision: 'matched', allocatedBaseAmount: amount }
        ]);
      }
      expect(await bill()).toMatchObject({ status: 'Paid', remaining: 0 });
      expect((await getBook()).transactions).toEqual(before.transactions);
      expect(output).not.toContain('Private lunch memo');
    });
  });

  it('accepts confirmed duplicate row numbers and saved IDs across a workbook reopen', async () => {
    await withDisposableDesktop(async ({ today, mutate, getBook, reopen }) => {
      const row = {
        template: 'expense_paid',
        primaryAccount: 'Cash',
        category: 'General',
        amount: 100,
        date: today
      };
      const half = { ...row, amount: 50 };
      const write = (id, entries, extra = {}) =>
        mutate('record_transactions', id, { entries, ...extra });
      const initial = await write('manual', [row]);
      expect(initial).toMatchObject({ ok: true, result: { status: 'saved' } });
      const original = await getBook();
      expect(original.transactions[0].description).toBe('General paid');
      const replace = { replaceTransactionId: original.transactions[0].id };
      const warning = await write('review-halves', [half, half], replace);
      expect(warning).toMatchObject({
        ok: false,
        error: { code: 'possible_duplicate', row: 2, candidateRows: [1] }
      });
      expect(await getBook()).toEqual(original);
      const saved = await write(
        'separate-halves',
        [half, { ...half, confirmedDuplicateRows: warning.error.candidateRows }],
        replace
      );
      expect(saved).toMatchObject({ ok: true, result: { status: 'saved' } });
      expect(saved.result.revision_ids).toHaveLength(1);
      await reopen();
      const ids = (await getBook()).transactions.map((tx) => tx.id);
      expect(ids).toHaveLength(2);
      const review = await write('review-third', [half]);
      expect(review).toMatchObject({
        ok: false,
        error: { code: 'possible_duplicate', candidateIds: ids }
      });
      const third = await write('third', [
        { ...half, confirmedDuplicateIds: review.error.candidateIds }
      ]);
      expect(third).toMatchObject({ ok: true, result: { status: 'saved' } });
      await reopen();
      expect((await getBook()).transactions.map((tx) => tx.amount)).toEqual([50, 50, 50]);
      const undo = await mutate('undo_change', 'undo-third', {
        revision_id: third.result.revision_ids[0]
      });
      expect(undo.result.status).toBe('saved');
      expect((await getBook()).transactions.map((tx) => tx.id)).toEqual(ids);
    });
  });

  it('uses one recovery point across an entire one-to-many replacement', async () => {
    await withDisposableDesktop(async ({ today, mutate, getBook, reopen }) => {
      const row = {
        template: 'expense_paid',
        description: 'Groceries',
        primaryAccount: 'Cash',
        category: 'General',
        amount: 100,
        date: today
      };
      await mutate('record_transactions', 'purchase', { entries: [row] });
      const before = await getBook();
      const replaceTransactionId = before.transactions[0].id;
      const replacement = await mutate('record_transactions', 'replace', {
        replaceTransactionId,
        entries: [
          { ...row, amount: 70 },
          { ...row, amount: 30, description: 'Delivery' }
        ]
      });
      expect(replacement).toMatchObject({
        ok: true,
        result: { status: 'saved', replacedTransactionId: replaceTransactionId }
      });
      expect(replacement.result.revision_ids).toHaveLength(1);
      await reopen();
      expect((await getBook()).transactions.map((t) => t.amount)).toEqual([70, 30]);
      const undo = await mutate('undo_change', 'undo-replacement', {
        revision_id: replacement.result.revision_ids[0]
      });
      expect(undo).toMatchObject({ ok: true, result: { status: 'saved' } });
      expect((await getBook()).transactions).toEqual(before.transactions);
    });
  });

  it('supports modern metadata without initialize and rejects unsupported versions with negotiation details', async () => {
    const discovery = await request('server/discover', current);
    expect(discovery.result).toMatchObject({
      supportedVersions: expect.arrayContaining(['2026-07-28', '2025-11-25']),
      ttlMs: expect.any(Number),
      cacheScope: 'private',
      resultType: 'complete',
      capabilities: { tools: {} }
    });
    expect((await request('tools/list', current)).result).toMatchObject({
      resultType: 'complete',
      ttlMs: expect.any(Number),
      cacheScope: 'private'
    });
    const unsupported = await request('tools/list', {
      _meta: { 'io.modelcontextprotocol/protocolVersion': '2099-01-01' }
    });
    expect(unsupported.error).toMatchObject({
      code: -32022,
      data: { requested: '2099-01-01', supported: discovery.result.supportedVersions }
    });
    expect((await request('tools/call', { ...current, ...context })).result).toMatchObject({
      isError: true,
      resultType: 'complete'
    });
  });

  it('forwards only the tool name and arguments with local credentials and reflects failures without exposing the session', async () => {
    await pair();
    await init();
    const result = await request('tools/call', { ...context, _meta: { progressToken: 'ignored' } });
    expect(result.result.isError).toBe(false);
    expect(toolOutput(result)).toEqual({
      ok: true,
      result: { workbook_id: 'demo', revision: 'v1', source: 'live' }
    });
    expect(requests).toEqual([{ name: context.name, args: {}, token: session.token }]);
    session.token = 'f'.repeat(64);
    await writeFile(sessionFile, JSON.stringify(session));
    respond = (conn) =>
      conn.end(
        JSON.stringify({
          ok: false,
          error: { code: 'workbook_changed', message: 'Refresh the workbook.' }
        }) + '\n'
      );
    const failed = await request('tools/call', context);
    expect(requests.at(-1).token).toBe(session.token);
    expect(failed.result.isError).toBe(true);
    expect(toolOutput(failed).error.code).toBe('workbook_changed');
    respond = (conn, raw) => conn.end(JSON.stringify({ ok: true, result: raw }) + '\n');
    expect((await request('tools/call', context)).result.isError).toBe(true);
    await rm(sessionFile);
    expect(toolOutput(await request('tools/call', context)).error.code).toBe('not_connected');
    expect(requests).toHaveLength(3);
  });

  it('refuses non-private or redirected credentials and sockets', async () => {
    await pair();
    await init();
    for (const [file, mode] of [
      [sessionDir, 0o700],
      [sessionFile, 0o600],
      [session.socket, 0o600]
    ]) {
      await chmod(file, mode | 0o044);
      expect(toolOutput(await request('tools/call', context)).error.code).toBe('not_connected');
      await chmod(file, mode);
    }
    const original = sessionFile + '.original';
    await rename(sessionFile, original);
    await symlink(original, sessionFile);
    expect((await request('tools/call', context)).result.isError).toBe(true);
    await rm(sessionFile);
    await writeFile(
      sessionFile,
      JSON.stringify({ ...session, socket: path.join(home, '0123456789abcdefabcd.sock') }),
      { mode: 0o600 }
    );
    expect((await request('tools/call', context)).result.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  it('rejects malformed messages and unadvertised tools without contacting the host, then recovers', async () => {
    await pair();
    await init();
    send('not-json');
    expect((await read()).error.code).toBe(-32700);
    send('x'.repeat(520 * 1024));
    expect((await read()).error.code).toBe(-32600);
    expect((await request('tools/call', { name: 'delete_workbook' })).error.code).toBe(-32602);
    expect((await request('tools/call', { ...context, arguments: [] })).error.code).toBe(-32602);
    for (const params of [
      { name: 'find_transactions', arguments: { workbook_id: 'demo', limit: 101 } },
      { name: 'read_record_memo', arguments: { workbook_id: 'demo', kind: 'transaction' } },
      ...[
        { confirmedDuplicateIds: ['x', 'x'] },
        { confirmedDuplicateRows: [0] },
        { confirmedDuplicateRows: [1, 1] }
      ].map((fields) => ({
        name: 'record_transactions',
        arguments: {
          workbook_id: 'demo',
          revision: 'rev',
          request_id: 'invalid',
          entries: [fields]
        }
      })),
      {
        name: 'delete_transactions',
        arguments: { workbook_id: 'demo', revision: 'rev', request_id: 'x', transactionIds: [''] }
      },
      {
        name: 'delete_transactions',
        arguments: { workbook_id: 'demo', revision: 'rev', request_id: 'x', query: 'Lunch' }
      },
      {
        name: 'record_transactions',
        arguments: { workbook_id: 'demo', request_id: '../unsafe', revision: 'v1', entries: [] }
      },
      {
        name: 'apply_financial_actions',
        arguments: {
          workbook_id: 'demo',
          request_id: 'write-1',
          revision: 'v1',
          actions: [{ name: 'anything', arguments: JSON.parse('{"__proto__":{"bad":true}}') }]
        }
      },
      { ...context, arguments: { token: 'secret' } }
    ]) {
      const malformed = await request('tools/call', params);
      expect(malformed.result.isError).toBe(true);
      expect(toolOutput(malformed).error.code).toBe('invalid_arguments');
    }
    expect((await request('invalid')).error.code).toBe(-32601);
    expect((await request('ping')).result).toEqual({});
    expect(requests).toEqual([]);
  });

  it('does not retry when an edit loses its acknowledgement, or send a response for a cancelled call', async () => {
    await pair();
    await init();
    respond = (conn) => conn.destroy();
    const args = {
      workbook_id: 'demo',
      revision: 'v1',
      request_id: 'record-1',
      entries: [
        {
          date: '2026-12-03',
          description: 'Tea',
          amount: 25,
          primaryAccount: 'Cash',
          template: 'expense_paid',
          category: 'General'
        }
      ]
    };
    const result = await request('tools/call', { name: 'record_transactions', arguments: args });
    expect(result.result.isError).toBe(true);
    expect(toolOutput(result).error.code).toBe('save_uncertain');
    expect(requests.map((req) => req.args)).toEqual([args]);
    const incoming = new Promise((resolve) => {
      respond = (conn) => resolve(conn);
    });
    send({ id: 'abandon', method: 'tools/call', params: context });
    const pending = await incoming;
    send({ method: 'notifications/cancelled', params: { requestId: 'abandon' } });
    await once(pending, 'close', { signal: AbortSignal.timeout(1500) });
    expect((await request('ping')).result).toEqual({});
    expect(output).not.toContain('abandon');
  });
});
