import React from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { makeTransactionTableWorkbook } from '@cavalry/finance-core/test-fixtures/transaction-table-scenarios.js';
import { AmountVisibilityProvider } from '../../src/renderer/app/AmountVisibilityProvider.jsx';
import { TransactionRoute } from '../../src/renderer/features/transactions/TransactionRoute.jsx';
import {
  createTransactionControllerState,
  reduceTransactionControllerAction
} from '../../src/renderer/features/transactions/transaction-controller.js';
import { buildTransactionFeatureModel } from '../../src/renderer/features/transactions/transaction-model.js';
import { SettingsRoute } from '../../src/renderer/features/settings/SettingsRoute.jsx';
import { CategoryRoute } from '../../src/renderer/features/categories/CategoryRoute.jsx';

describe('Money and management workspaces', () => {
  it('removes filters independently, including either end of a date range', async () => {
    const user = userEvent.setup();
    const workbook = makeTransactionTableWorkbook();
    let state = createTransactionControllerState({
      view: {
        start: '2026-01-01',
        end: '2026-12-30',
        minAmount: '0',
        maxAmount: '100000',
        search: 'coffee',
        accountId: 'cash',
        categoryId: 'food',
        type: 'expense',
        page: 3
      }
    });
    function renderRoute() {
      return (
        <TransactionRoute
          model={buildTransactionFeatureModel(workbook, state)}
          onAction={(action) => {
            state = reduceTransactionControllerAction(workbook, state, action).state;
            view.rerender(renderRoute());
          }}
        />
      );
    }
    const view = render(renderRoute());
    for (const [index, name] of [
      'from',
      'through',
      'account',
      'category',
      'at least',
      'up to'
    ].entries()) {
      const group = screen.getByRole('group', { name: 'Applied filters' });
      expect(within(group).getAllByRole('button')).toHaveLength(6 - index);
      await user.click(within(group).getByRole('button', { name: 'Clear ' + name + ' filter' }));
      expect(state.view).toMatchObject({ type: 'expense', page: 1, search: 'coffee' });
      if (index === 0) expect(state.view.dateRange).toEqual({ start: '', end: '2026-12-30' });
    }
    expect(screen.queryByRole('group', { name: 'Applied filters' })).toBeNull();
  });
  it('masks the header, transaction values and filter amounts together', () => {
    const workbook = makeTransactionTableWorkbook();
    const state = createTransactionControllerState({ view: { minAmount: '136.79' } });
    const model = buildTransactionFeatureModel(workbook, state);
    const { container } = render(
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <TransactionRoute model={model} />
      </AmountVisibilityProvider>
    );
    expect(container.textContent).not.toContain('136.79');
    expect(container.textContent).not.toContain(model.stats[0].value);
    expect(container.textContent).not.toContain(model.cashMovement.incoming);
    expect(container.textContent).not.toContain(model.cashMovement.outgoing);
    expect(container.querySelector('[aria-label="Amount hidden"]')).not.toBeNull();
    expect(screen.getByText('Total Income')).not.toBeNull();
  });
  it('combines category type and search and keeps the filter across view changes', async () => {
    const user = userEvent.setup();
    render(
      <CategoryRoute
        model={{
          categoryRows: [
            { id: '1', name: 'Train', typeLabel: 'Expense', spent: 5 },
            { id: '2', name: 'Salary', typeLabel: 'Income', spent: 15 },
            { id: '3', name: 'Weekend work', typeLabel: 'Income', spent: 10 }
          ]
        }}
      />
    );
    const types = within(screen.getByRole('group', { name: 'Category type' }));
    await user.click(types.getByRole('button', { name: /Income/ }));
    expect(screen.getAllByRole('article')).toHaveLength(2);
    await user.type(screen.getByRole('searchbox', { name: 'Search categories' }), 'work');
    await user.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByRole('article', { name: 'Weekend work category' })).not.toBeNull();
    await user.click(screen.getByRole('button', { name: 'Clear category search' }));
    expect(screen.getAllByRole('article')).toHaveLength(2);
    await user.click(types.getByRole('button', { name: 'All' }));
    expect(screen.getAllByRole('article')).toHaveLength(3);
  });
  it('finds people by name, type or note, keeps context and archives only the visible person', async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    render(
      <SettingsRoute
        onAction={onAction}
        model={{
          workbook: { name: 'Demo', currency: 'PHP' },
          counterparties: [
            { id: 'p1', name: 'Alice', note: 'Project', kindLabel: 'Client' },
            { id: 'p2', name: 'Mara', note: 'Studio', kindLabel: 'Merchant' }
          ]
        }}
      />
    );
    const directory = within(screen.getByRole('list', { name: 'People and merchants' }));
    const input = screen.getByRole('searchbox', { name: 'Find people and merchants' });
    for (const query of ['mar', 'MERCH', 'studio']) {
      await user.clear(input);
      await user.type(input, query);
      expect(directory.getAllByRole('listitem')).toHaveLength(1);
      expect(directory.getByText('Mara')).not.toBeNull();
    }
    await user.click(screen.getByRole('tab', { name: 'Appearance' }));
    await user.keyboard('{Home}');
    expect(input.value).toBe('studio');
    await user.click(directory.getByRole('button', { name: 'Archive counterparty' }));
    expect(onAction).toHaveBeenLastCalledWith({
      type: 'archive-counterparty',
      payload: { counterpartyId: 'p2' }
    });
    await user.click(screen.getByRole('button', { name: 'Clear directory search' }));
    expect(document.activeElement).toBe(input);
    expect(directory.getAllByRole('listitem')).toHaveLength(2);
  });
});
