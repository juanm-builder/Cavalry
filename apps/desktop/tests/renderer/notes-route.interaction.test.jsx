import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import {
  AmountVisibilityProvider,
  AMOUNT_VISIBILITY_STORAGE_KEY
} from '../../src/renderer/app/AmountVisibilityProvider.jsx';
import { AppShell } from '../../src/renderer/app/AppShell.jsx';
import { NotesRoute } from '../../src/renderer/features/notes/NotesRoute.jsx';
import { createNullRendererPorts } from '../../src/renderer/platform/ports.js';
import {
  sourceKeys,
  readNotesDraft
} from '../../src/renderer/features/notes/notes-draft-storage.js';

function makeWorkbook() {
  return {
    id: 'notes-interaction-workbook',
    version: 2,
    name: 'Notes Interaction',
    year: 2026,
    currency: 'PHP',
    settings: { usdToBaseRate: 58 },
    accounts: [
      {
        id: 'cash',
        name: 'Cash',
        group: 'asset',
        subtype: 'cash',
        currency: 'PHP',
        isActive: true
      },
      {
        id: 'bank',
        name: 'BPI Checking',
        group: 'asset',
        subtype: 'checking',
        currency: 'PHP',
        isActive: true
      },
      {
        id: 'card',
        name: 'Credit Card',
        group: 'liability',
        subtype: 'credit_card',
        currency: 'PHP',
        isActive: true
      },
      {
        id: 'food-expense',
        name: 'Food Expense',
        group: 'expense',
        currency: 'PHP',
        isActive: true
      },
      {
        id: 'transport-expense',
        name: 'Transportation Expense',
        group: 'expense',
        currency: 'PHP',
        isActive: true
      }
    ],
    categories: [
      {
        id: 'food',
        name: 'Food',
        type: 'expense',
        color: '#deb063',
        linkedAccountId: 'food-expense',
        currency: 'PHP',
        isActive: true
      },
      {
        id: 'transportation',
        name: 'Transportation',
        type: 'expense',
        color: '#68c89b',
        linkedAccountId: 'transport-expense',
        currency: 'PHP',
        isActive: true
      }
    ],
    counterparties: [],
    transactions: [],
    recurringItems: [],
    recurringReconciliations: [],
    sheets: []
  };
}

function makeServices() {
  let sequence = 0;
  return {
    today: () => '2026-07-29',
    defaultDate: () => '2026-07-29',
    now: () => '2026-07-29T01:00:00.000Z',
    createId(prefix = 'id') {
      sequence += 1;
      return `${prefix}-notes-${sequence}`;
    },
    transactionBuilderServices: {
      createId(prefix = 'id') {
        sequence += 1;
        return `${prefix}-notes-${sequence}`;
      }
    }
  };
}

function installMemoryStorage() {
  const stored = new Map();
  const originalStorage = Object.getOwnPropertyDescriptor(window, 'localStorage');
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      clear: () => stored.clear(),
      getItem: (key) => (stored.has(key) ? stored.get(key) : null),
      removeItem: (key) => stored.delete(key),
      setItem: (key, value) => stored.set(key, String(value))
    }
  });
  return () => {
    if (originalStorage) Object.defineProperty(window, 'localStorage', originalStorage);
    else delete window.localStorage;
  };
}

let restoreStorage;
beforeEach(() => {
  restoreStorage = installMemoryStorage();
});
afterEach(() => {
  restoreStorage();
});
const note = '2026-07-29\n₱180 food cash';
async function review(user, text = note) {
  await user.type(screen.getByLabelText('Transaction notes'), text);
  await user.click(screen.getByRole('button', { name: 'Review transactions' }));
}
function Harness({ onCommand = () => {} }) {
  const [workbook, setWorkbook] = React.useState(makeWorkbook);
  return (
    <NotesRoute
      workbook={workbook}
      services={makeServices()}
      onCommandResult={(result) => {
        onCommand(result);
        setWorkbook(result.workbook);
        return result;
      }}
    />
  );
}

describe('Notes route', () => {
  it('reviews and edits both transfer accounts without an expense category or negative amount', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    await review(user, '2026-07-29\ntransfer 2k from BPI to Cash');
    expect(
      screen.getByRole('button', { name: /Change account for .*BPI Checking$/ })
    ).not.toBeNull();
    expect(screen.getByRole('button', { name: /Change destination for .*Cash$/ })).not.toBeNull();
    expect(screen.getByLabelText('Transfer ₱2,000').textContent).toBe('₱2,000');
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    expect(screen.getByRole('button', { name: 'From account · BPI Checking' })).not.toBeNull();
    expect(screen.getByRole('button', { name: 'To account · Cash' })).not.toBeNull();
    expect(screen.queryByRole('button', { name: /Category ·/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    const result = onCommandResult.mock.calls[0][0];
    expect(result.ok).toBe(true);
    expect(result.transactions[0]).toMatchObject({ template: 'transfer', categoryId: '' });
    expect(result.transactions[0].lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ accountId: 'bank', direction: 'credit', amount: 2000 }),
        expect.objectContaining({ accountId: 'cash', direction: 'debit', amount: 2000 })
      ])
    );
  });

  it('offers only active asset names for debit and posts the explicit choice after Add', async () => {
    const user = userEvent.setup();
    const workbook = makeWorkbook();
    workbook.accounts.push(
      { id: 'reserve', name: 'Reserve', group: 'asset', subtype: 'bank', currency: 'PHP' },
      { id: 'inactive', name: 'Closed bank', group: 'asset', isActive: false },
      { id: 'hidden', name: 'System asset', group: 'asset', isSystem: true }
    );
    const onCommandResult = vi.fn();
    render(
      <NotesRoute workbook={workbook} services={makeServices()} onCommandResult={onCommandResult} />
    );
    const text = 'July 25\nfood 180 cash\n\nJuly 26\nfood 2,450 debit';
    await review(user, text);
    expect(screen.getByText('1 ready')).not.toBeNull();
    expect(screen.getByText('1 to check')).not.toBeNull();
    expect(document.querySelector('.notes-totals strong').textContent).toBe('−₱180');
    expect(screen.getAllByRole('heading', { level: 3 }).map((item) => item.textContent)).toEqual([
      'Saturday, Jul 25, 2026',
      'Sunday, Jul 26, 2026'
    ]);
    const choose = screen.getByRole('button', { name: 'Choose account for Food' });
    await user.hover(choose);
    expect(document.querySelector('.notes-pad-line.is-active.is-flagged')?.dataset.line).toBe('5');
    await user.click(choose);
    const picker = within(screen.getByRole('dialog', { name: 'Choose asset account' }));
    expect(
      picker.getAllByRole('button', { pressed: false }).map((item) => item.textContent)
    ).toEqual(['Cash', 'BPI Checking', 'Reserve']);
    expect(picker.queryByRole('button', { pressed: true })).toBeNull();
    expect(screen.queryByText(/debit card/i)).toBeNull();
    await user.click(picker.getByRole('button', { name: 'Reserve' }));
    expect(screen.getByText('2 ready')).not.toBeNull();
    expect(document.querySelector('.notes-totals strong').textContent).toBe('−₱2,630');
    expect(screen.getByLabelText('Transaction notes').value).toBe(text);
    expect(readNotesDraft(workbook).entries[1].primaryAccountId).toBe('reserve');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    await user.click(screen.getByRole('button', { name: 'Choose account for Food' }));
    await user.click(screen.getByRole('button', { name: 'BPI Checking' }));
    expect(onCommandResult).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Add 2 transactions' }));
    expect(onCommandResult.mock.calls[0][0].transactions[1].lines).toContainEqual(
      expect.objectContaining({ accountId: 'bank', direction: 'credit', amount: 2450 })
    );
  });

  it('keeps amount and exchange-rate warnings when quick-picking accounts', async () => {
    const user = userEvent.setup();
    const workbook = makeWorkbook();
    render(<NotesRoute workbook={workbook} services={makeServices()} />);
    await review(user, 'food 150 or 185 debit?\nfood 30 USD debit');
    for (const trigger of screen.getAllByRole('button', { name: /Choose account for/ })) {
      await user.click(trigger);
      await user.click(screen.getByRole('button', { name: 'BPI Checking' }));
    }
    const { entries } = readNotesDraft(workbook);
    expect(entries.map((row) => row.primaryAccountId)).toEqual(['bank', 'bank']);
    expect(entries[0].issues.some((item) => item.field === 'amount')).toBe(true);
    expect(entries[1].issues.some((item) => item.field === 'fxRateToBase')).toBe(true);
    expect(screen.getByRole('button', { name: 'Add 0 transactions' }).disabled).toBe(true);
  });

  it('rechecks duplicates when a previously edited row changes accounts', async () => {
    const user = userEvent.setup();
    const onCommand = vi.fn();
    render(<Harness onCommand={onCommand} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    await user.click(screen.getByRole('button', { name: /Clear the Notes draft/ }));
    await review(user, '2026-07-29\nfood 180 debit');
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.click(screen.getByRole('button', { name: /Paid from · Choose account/ }));
    await user.click(screen.getByRole('button', { name: 'BPI Checking' }));
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    await user.click(screen.getByRole('button', { name: /Change account for Food/ }));
    await user.click(screen.getByRole('button', { name: 'Cash' }));
    expect(screen.getByText(/matching transaction is already recorded/)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Add 0 transactions' }).disabled).toBe(true);
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it('centers the insertion point on the measured glyph and returns selection and IME to the native editor', async () => {
    const user = userEvent.setup();
    const { container } = render(
      <NotesRoute workbook={makeWorkbook()} services={makeServices()} />
    );
    const input = screen.getByLabelText('Transaction notes');
    const mirror = container.querySelector('.notes-pad-lines');
    await user.type(input, 'DD{Enter}D');
    const bounds = vi
      .spyOn(mirror, 'getBoundingClientRect')
      .mockReturnValue({ left: 10, top: 20, width: 300 });
    const original = document.createRange.bind(document);
    const ranges = vi.spyOn(document, 'createRange').mockImplementation(() => {
      const range = original();
      range.getBoundingClientRect = () => ({ left: 95, top: 83, height: 16 });
      return range;
    });
    try {
      fireEvent.click(input);
      expect(mirror.hasAttribute('data-caret')).toBe(true);
      expect(mirror.style.getPropertyValue('--caret-left')).toBe('85px');
      expect(mirror.style.getPropertyValue('--caret-center')).toBe('71px');
      fireEvent.compositionStart(input);
      expect(mirror.hasAttribute('data-caret')).toBe(false);
      fireEvent.compositionEnd(input);
      expect(mirror.hasAttribute('data-caret')).toBe(true);
      input.setSelectionRange(0, 2);
      fireEvent.select(input);
      expect(mirror.hasAttribute('data-caret')).toBe(false);
      expect(input.value).toBe('DD\nD');
    } finally {
      ranges.mockRestore();
      bounds.mockRestore();
    }
  });

  it('keeps saved drafts and unfinished edits private when amounts are hidden', async () => {
    const user = userEvent.setup();
    const workbook = makeWorkbook();
    const page = render(<NotesRoute workbook={workbook} services={makeServices()} />);
    await review(user, 'food 9876 cash');
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    page.unmount();
    window.localStorage.setItem(AMOUNT_VISIBILITY_STORAGE_KEY, 'true');
    render(
      <AmountVisibilityProvider>
        <NotesRoute workbook={workbook} services={makeServices()} />
      </AmountVisibilityProvider>
    );
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByLabelText('Transaction notes').readOnly).toBe(true);
    expect(document.body.innerHTML).not.toMatch(/9,?876/);
    expect(readNotesDraft(workbook).editingEntry.amount).toBe(9876);
  });

  it('lets the user try a sample and review with the keyboard without adding anything', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    const pad = screen.getByLabelText('Transaction notes');
    expect(pad.value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Try an example' }));
    expect(document.activeElement).toBe(pad);
    expect(pad.value).toContain('coffee');
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(screen.getAllByRole('article').length).toBeGreaterThan(0);
    expect(onCommandResult).not.toHaveBeenCalled();
  });

  it('keeps added rows linked to their actual source lines after a new review', async () => {
    const user = userEvent.setup();
    const onCommand = vi.fn();
    render(<Harness onCommand={onCommand} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    const input = screen.getByLabelText('Transaction notes');
    await user.clear(input);
    await review(user, 'Keep this receipt\n' + note + '\nfood 190 cash');
    await user.hover(screen.getByRole('button', { name: /Edit transaction 1/ }));
    expect(document.querySelector('.notes-pad-line.is-active')?.dataset.line).toBe('3');
    expect(screen.getByText('1 ready')).not.toBeNull();
    expect(screen.getByText('1 added')).not.toBeNull();
    expect(document.querySelector('.notes-totals strong').textContent).toBe('−₱190');
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it('distinguishes the same purchase on different days when no date heading was written', () => {
    const first = sourceKeys([{ sourceText: '180 food cash', date: '2026-07-29' }])[0];
    const next = sourceKeys([{ sourceText: '180 food cash', date: '2026-07-30' }])[0];
    expect(first.sourceKey).not.toBe(next.sourceKey);
  });

  it('does not overwrite an unreadable stored draft with an empty note', () => {
    const key = 'cavalry.notes.draft.notes-interaction-workbook';
    window.localStorage.setItem(key, '{broken data');
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
    expect(window.localStorage.getItem(key)).toBe('{broken data');
  });

  it('discards a delayed AI review when the workbook changed while it was running', async () => {
    const user = userEvent.setup();
    let finish;
    const advisor = {
      invoke: vi.fn(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
    };
    const onCommandResult = vi.fn();
    const workbook = makeWorkbook();
    const view = render(
      <NotesRoute
        workbook={workbook}
        services={makeServices()}
        advisor={advisor}
        onCommandResult={onCommandResult}
      />
    );
    await user.type(screen.getByLabelText('Transaction notes'), note);
    await user.click(screen.getByRole('button', { name: 'Use AI' }));
    view.rerender(
      <NotesRoute
        workbook={{ ...workbook, name: 'Changed elsewhere' }}
        services={makeServices()}
        advisor={advisor}
        onCommandResult={onCommandResult}
      />
    );
    finish({ ok: false, unavailable: true });
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('workbook changed')
    );
    expect(onCommandResult).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Edit transaction/ })).toBeNull();
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
  });
  it('keeps writing intact, reviews offline, and only commits on the separate Add action', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    const advisor = { invoke: vi.fn() };
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
        advisor={advisor}
      />
    );
    await review(user);
    expect(onCommandResult).not.toHaveBeenCalled();
    expect(advisor.invoke).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
    expect(screen.getByRole('heading', { name: 'Wednesday, Jul 29, 2026' })).not.toBeNull();
    expect(screen.getByText('1 ready')).not.toBeNull();
    expect(screen.queryByText(/Saved on this device/i)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    expect(onCommandResult).toHaveBeenCalledTimes(1);
    expect(onCommandResult.mock.calls[0][0].transactions[0].amount).toBe(180);
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
  });

  it('keeps headings and reminders as a useful note without fabricated transaction rows', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    const writing =
      'Thursday notes\nRemember to buy coffee tomorrow\nNeed to check the grocery receipt';
    await review(user, writing);
    expect(screen.getByText(/No transactions found/)).not.toBeNull();
    expect(screen.getByLabelText('Transaction notes').value).toBe(writing);
    expect(onCommandResult).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /Edit transaction/ })).toBeNull();
  });

  it('retains uncertain details until explicit confirmation, which still does not save to the ledger', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    await review(user, '2026-07-29\nfood cash 180 or 160?');
    expect(screen.getByRole('button', { name: 'Add 0 transactions' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.clear(screen.getByLabelText('Amount'));
    await user.type(screen.getByLabelText('Amount'), '160');
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    expect(onCommandResult).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    expect(onCommandResult.mock.calls[0][0].transactions[0].amount).toBe(160);
  });

  it('removes an unwanted candidate without changing the original writing', async () => {
    const user = userEvent.setup();
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.click(screen.getByRole('button', { name: 'Remove draft 1' }));
    expect(screen.queryByRole('button', { name: /Edit transaction/ })).toBeNull();
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review' }));
    expect(screen.getByRole('status').textContent).toContain('Draft removed');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.getByRole('button', { name: 'Add 1 transaction' }).disabled).toBe(false);
  });

  it('focuses an invalid field, closes its menu before the editor and preserves an explicit add', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    await review(user);
    const edit = screen.getByRole('button', { name: /Edit transaction 1/ });
    await user.click(edit);
    const amount = screen.getByLabelText('Amount');
    await user.clear(amount);
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    expect(document.activeElement).toBe(amount);
    expect(amount.getAttribute('aria-invalid')).toBe('true');
    await user.click(screen.getByRole('combobox', { name: 'Currency' }));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(edit.getAttribute('aria-expanded')).toBe('true');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(document.activeElement).toBe(edit));
    await user.click(edit);
    await user.keyboard('{Meta>}{Enter}{/Meta}');
    expect(edit.getAttribute('aria-expanded')).toBe('false');
    expect(onCommandResult).not.toHaveBeenCalled();
  });

  it('preserves legitimate duplicate lines but prevents adding the same prepared note twice', async () => {
    const user = userEvent.setup();
    const onCommand = vi.fn();
    render(<Harness onCommand={onCommand} />);
    await review(user, `${note}\n₱180 food cash`);
    await user.click(screen.getByRole('button', { name: 'Add 2 transactions' }));
    expect(onCommand.mock.calls[0][0].transactions).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Review transactions' }));
    expect(screen.getByText('These transactions are already added.')).not.toBeNull();
    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: 'Add 2 transactions' })).toBeNull();
  });

  it('requires another review after the original note changes', async () => {
    const user = userEvent.setup();
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={onCommandResult}
      />
    );
    await review(user);
    await user.type(screen.getByLabelText('Transaction notes'), '\n₱90 food cash');
    expect(screen.getByRole('button', { name: 'Add 1 transaction' }).disabled).toBe(true);
    await user.click(screen.getByRole('button', { name: 'Review transactions' }));
    await user.click(screen.getByRole('button', { name: 'Add 2 transactions' }));
    expect(onCommandResult.mock.calls[0][0].transactions).toHaveLength(2);
  });

  it('restores the note, pending review, and an unfinished edit after remount', async () => {
    const user = userEvent.setup();
    const workbook = makeWorkbook();
    const view = render(<NotesRoute workbook={workbook} services={makeServices()} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.clear(screen.getByLabelText('Amount'));
    await user.type(screen.getByLabelText('Amount'), '175');
    view.unmount();
    render(<NotesRoute workbook={workbook} services={makeServices()} />);
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
    expect(screen.getByLabelText('Amount').value).toBe('175');
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    expect(screen.getByRole('button', { name: 'Add 1 transaction' }).disabled).toBe(false);
  });

  it('reports failed draft persistence and makes clearing reversible', async () => {
    const user = userEvent.setup();
    const storage = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('full');
    });
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    await user.type(screen.getByLabelText('Transaction notes'), 'remember this');
    expect(screen.getByRole('alert').textContent).toContain('could not be saved');
    await user.click(screen.getByRole('button', { name: /Clear the Notes draft/ }));
    expect(screen.getByLabelText('Transaction notes').value).toBe('');
    await user.click(screen.getByRole('button', { name: 'Undo clear' }));
    expect(screen.getByLabelText('Transaction notes').value).toBe('remember this');
    storage.mockRestore();
  });

  it('keeps the draft ready when the application rejects a commit', async () => {
    const user = userEvent.setup();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        onCommandResult={() => ({ ok: false, errors: [{ message: 'Could not save workbook.' }] })}
      />
    );
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    expect(screen.getByRole('alert').textContent).toContain('Could not save workbook');
    expect(screen.getByRole('button', { name: 'Add 1 transaction' }).disabled).toBe(false);
  });

  it('updates a committed row in place, while Cancel leaves its ledger transaction unchanged', async () => {
    const user = userEvent.setup();
    const onCommand = vi.fn();
    render(<Harness onCommand={onCommand} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    const id = onCommand.mock.calls[0][0].transactions[0].id;
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.clear(screen.getByLabelText('Amount'));
    await user.type(screen.getByLabelText('Amount'), '999');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCommand).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    expect(screen.getByLabelText('Amount').value).toBe('180');
    await user.clear(screen.getByLabelText('Amount'));
    await user.type(screen.getByLabelText('Amount'), '175');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    const result = onCommand.mock.calls[1][0];
    expect(result.workbook.transactions).toHaveLength(1);
    expect(result.transactions[0]).toMatchObject({ id, amount: 175 });
  });

  it('never calls AI until requested and falls back to review without committing if unavailable', async () => {
    const user = userEvent.setup();
    const advisor = { invoke: vi.fn(async () => ({ ok: false, unavailable: true })) };
    const onCommandResult = vi.fn();
    render(
      <NotesRoute
        workbook={makeWorkbook()}
        services={makeServices()}
        advisor={advisor}
        onCommandResult={onCommandResult}
      />
    );
    await user.type(screen.getByLabelText('Transaction notes'), note);
    expect(advisor.invoke).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Use AI' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Add 1 transaction' })).not.toBeNull()
    );
    expect(advisor.invoke).toHaveBeenCalled();
    expect(onCommandResult).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
  });

  it('opens the Assistant settings tab from a Notes connection notice', async () => {
    const user = userEvent.setup();
    const services = makeServices();
    const ports = createNullRendererPorts({
      advisor: {
        invoke: async (method) =>
          method === 'getSettings'
            ? { ok: true, settings: { provider: 'openai', hasApiKey: false } }
            : { ok: false, unavailable: true }
      },
      clock: { now: services.now, today: services.today },
      ids: { create: services.createId }
    });
    render(<AppShell initialWorkbook={makeWorkbook()} ports={ports} routeId="notes" />);
    await user.type(screen.getByLabelText('Transaction notes'), note);
    await user.click(screen.getByRole('button', { name: 'Use AI' }));
    await user.click(await screen.findByRole('button', { name: 'AI settings' }));
    expect(await screen.findByRole('tab', { name: 'Assistant', selected: true })).not.toBeNull();
    expect(screen.getByRole('heading', { name: 'Model connection' })).not.toBeNull();
  });

  it('wires Notes through the app shell and persists only after reviewed transactions are added', async () => {
    const user = userEvent.setup();
    const save = vi.fn(async () => ({ ok: true, savedAt: '2026-07-29T01:00:01.000Z' }));
    const cacheSave = vi.fn(async () => ({ ok: true }));
    const services = makeServices();
    const ports = createNullRendererPorts({
      workbookStorage: { save },
      browserCache: { save: cacheSave },
      clock: { now: services.now, today: services.today },
      ids: { create: services.createId }
    });
    render(<AppShell initialWorkbook={makeWorkbook()} ports={ports} routeId="dashboard" />);
    await user.click(
      within(screen.getByRole('navigation', { name: 'Workbook' })).getByRole('button', {
        name: 'Notes'
      })
    );
    await review(user);
    expect(save).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    await waitFor(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls.at(-1)[0].transactions).toHaveLength(1);
    expect(cacheSave).toHaveBeenCalled();
  });
  it('clears an orphan editor when its saved transaction is deleted elsewhere', async () => {
    const user = userEvent.setup();
    function ExternalDeleteHarness() {
      const [workbook, setWorkbook] = React.useState(makeWorkbook);
      return (
        <>
          <button onClick={() => setWorkbook((current) => ({ ...current, transactions: [] }))}>
            Delete elsewhere
          </button>
          <NotesRoute
            workbook={workbook}
            services={makeServices()}
            onCommandResult={(result) => {
              setWorkbook(result.workbook);
              return result;
            }}
          />
        </>
      );
    }
    render(<ExternalDeleteHarness />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.click(screen.getByRole('button', { name: 'Delete elsewhere' }));
    expect(screen.queryByLabelText('Amount')).toBeNull();
    expect(screen.getByRole('button', { name: 'Review transactions' }).disabled).toBe(false);
    expect(screen.getByLabelText('Transaction notes').value).toBe(note);
  });

  it('does not restore an editor whose committed transaction was removed before reload', () => {
    const entry = {
      id: 'saved-row',
      transactionId: 'gone',
      amount: 180,
      date: '2026-07-29',
      description: 'Food',
      categoryId: 'food',
      primaryAccountId: 'cash',
      currency: 'PHP',
      issues: []
    };
    window.localStorage.setItem(
      'cavalry.notes.draft.notes-interaction-workbook',
      JSON.stringify({ text: note, entries: [entry], editingEntry: { ...entry, amount: 175 } })
    );
    expect(readNotesDraft(makeWorkbook())).toMatchObject({
      text: note,
      entries: [],
      editingEntry: null
    });
  });

  it('shows the parsed foreign currency even when no account uses it', async () => {
    const user = userEvent.setup();
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    await review(user, 'EUR 180 food cash');
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    expect(screen.getByLabelText('Currency').textContent).toContain('EUR');
    expect(screen.getByLabelText('EUR to PHP rate')).not.toBeNull();
  });

  it('disables confirmation if the original note changed during editing', async () => {
    const user = userEvent.setup();
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.type(screen.getByLabelText('Transaction notes'), '\nfood 90 cash');
    expect(screen.getByRole('button', { name: 'Confirm details' }).disabled).toBe(true);
    expect(screen.getByRole('button', { name: 'Cancel' }).disabled).toBe(false);
  });

  it('does not claim a transaction was added without an application commit handler', async () => {
    const user = userEvent.setup();
    render(<NotesRoute workbook={makeWorkbook()} services={makeServices()} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    expect(screen.getByRole('alert').textContent).toContain('connection is unavailable');
    expect(screen.getByRole('button', { name: 'Add 1 transaction' }).disabled).toBe(false);
    expect(screen.queryByText('1 added')).toBeNull();
  });

  it('requires explicit duplicate review after a note is cleared and re-entered', async () => {
    const user = userEvent.setup();
    const onCommand = vi.fn();
    render(<Harness onCommand={onCommand} />);
    await review(user);
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    await user.click(screen.getByRole('button', { name: /Clear the Notes draft/ }));
    await review(user);
    expect(screen.getByText(/matching transaction is already recorded/)).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Add 0 transactions' }).disabled).toBe(true);
    expect(onCommand).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: /Edit transaction 1/ }));
    await user.click(screen.getByRole('button', { name: 'Confirm details' }));
    await user.click(screen.getByRole('button', { name: 'Add 1 transaction' }));
    expect(onCommand).toHaveBeenCalledTimes(2);
    expect(onCommand.mock.calls[1][0].workbook.transactions).toHaveLength(2);
  });
  it('shows the actual payment account and an explicit unresolved amount in review', async () => {
    const user = userEvent.setup();
    const workbook = makeWorkbook();
    workbook.accounts.push({
      id: 'gcash',
      name: 'GCash',
      group: 'asset',
      subtype: 'wallet',
      currency: 'PHP',
      isActive: true
    });
    render(<NotesRoute workbook={workbook} services={makeServices()} />);
    await review(user, 'food 180 GCash\nfood 220 or 200 GCash?');
    const rows = document.querySelectorAll('.notes-review-entry');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('.notes-payment-pill').textContent).toBe('GCash');
    expect(rows[1].querySelector('.notes-payment-pill').textContent).toBe('GCash');
    expect(within(rows[1]).getByLabelText('Check amount').textContent).toBe('Check amount');
    expect(rows[1].querySelector('.notes-entry-amount').textContent).not.toContain('₱0');
  });
});
