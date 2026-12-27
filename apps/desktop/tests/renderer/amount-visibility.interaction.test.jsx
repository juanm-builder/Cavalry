import React from 'react';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { makeIncomeAndExpenseWorkbook } from '@cavalry/finance-core/test-fixtures/core-workbook-fixtures.js';
import { AppShell } from '../../src/renderer/app/AppShell.jsx';
import {
  AmountVisibilityProvider,
  AMOUNT_REVEAL_MS,
  AMOUNT_VISIBILITY_STORAGE_KEY
} from '../../src/renderer/app/AmountVisibilityProvider.jsx';
import { WorkbookTopBar } from '../../src/renderer/shell/WorkbookTopBar.jsx';
import { PrivateValue } from '../../src/renderer/shared/PrivateValue.jsx';
import { WorkspaceFigure } from '../../src/renderer/shared/WorkspaceHeader.jsx';
import { MarkdownText } from '../../src/renderer/shared/MarkdownText.jsx';
import { SanitizedRichText } from '../../src/renderer/shared/SanitizedRichText.jsx';
import { maskFinancialText } from '../../src/renderer/shared/amount-privacy.js';
import { formatCurrencyAmount } from '../../src/renderer/shared/currency-format.js';

beforeEach(() => {
  const values = new Map();
  vi.stubGlobal('localStorage', {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear()
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const MONEY = /(?:[₱$€£¥]\s*[\d]|\b(?:PHP|USD|EUR)\s+\d)/u;

function expectNoDisplayedMoney(container) {
  expect(container.textContent).not.toMatch(MONEY);
  for (const node of container.querySelectorAll('[aria-label], [title], [aria-valuetext]')) {
    for (const attribute of ['aria-label', 'title', 'aria-valuetext']) {
      expect(node.getAttribute(attribute) || '').not.toMatch(MONEY);
    }
  }
}

describe('amount visibility', () => {
  it.each([
    '₱0.00',
    '-₱1,234.50',
    '− ₱1,234.50',
    '($200.00)',
    'USD 14.00',
    '14.00 PHP',
    '1 234,50 €',
    'CA$25.00',
    'PHP2220.00',
    '99USD',
    '-F\u202fCFA\u00a012,345.00',
    '-3\u202f102,99\u00a0$US',
    '−CN¥9,999.00',
    '\u061c-\u200f٣٬١٠٢٫٩٩\u00a0US$',
    '₱387k',
    '١٬٢٣٤٫٥٠ PHP'
  ])('masks the complete amount %s', (value) => {
    expect(maskFinancialText(value)).toBe('••••');
  });

  it('covers every currency supported by the register formatter', () => {
    for (const currency of Intl.supportedValuesOf('currency')) {
      const text = formatCurrencyAmount(-3102.99, currency);
      expect(maskFinancialText(text), currency).toBe('••••');
    }
  });

  it('preserves dates, percentages, counts and currency labels', () => {
    const text = 'Sep 10, 2026 · 3 accounts · 85% used · PHP';
    expect(maskFinancialText(text)).toBe(text);
  });

  it('toggles the whole app across routes, restores values, and remembers the choice', () => {
    const workbook = makeIncomeAndExpenseWorkbook();
    const original = JSON.stringify(workbook);
    const view = render(<AppShell initialWorkbook={workbook} />);
    expect(view.container.textContent).toMatch(MONEY);
    fireEvent.click(screen.getByRole('button', { name: 'Hide amounts' }));
    expect(screen.getByRole('button', { name: 'Show amounts' }).getAttribute('aria-pressed')).toBe(
      'true'
    );
    expectNoDisplayedMoney(view.container);
    for (const route of [
      'Accounts',
      'Transactions',
      'Budget',
      'Bills & Subscriptions',
      'Dashboard'
    ]) {
      fireEvent.click(screen.getByRole('button', { name: route, exact: true }));
      expectNoDisplayedMoney(view.container);
      expect(screen.getByRole('button', { name: 'Show amounts' })).toBeTruthy();
    }
    expect(JSON.stringify(workbook)).toBe(original);
    expect(window.localStorage.getItem(AMOUNT_VISIBILITY_STORAGE_KEY)).toBe('true');
    view.unmount();
    const reloaded = render(<AppShell initialWorkbook={workbook} />);
    expectNoDisplayedMoney(reloaded.container);
    fireEvent.click(screen.getByRole('button', { name: 'Show amounts' }));
    expect(reloaded.container.textContent).toMatch(MONEY);
    expect(window.localStorage.getItem(AMOUNT_VISIBILITY_STORAGE_KEY)).toBe('false');
  });

  it('redacts rich text and spoken/hover labels while preserving editable amounts', () => {
    const storage = { getItem: () => 'true', setItem: vi.fn() };
    const view = render(
      <AmountVisibilityProvider storage={storage}>
        <WorkbookTopBar />
        <PrivateValue as="button" title="Balance ₱9,876.00" aria-label="Savings ₱9,876.00">
          ₱9,876.00
        </PrivateValue>
        <PrivateValue as="strong" amount>
          {9876}
        </PrivateValue>
        <MarkdownText text="Spent **₱250.00**, with USD 20.00 remaining." />
        <SanitizedRichText html={'<p title="₱800.00">Bill <b>₱800.00</b></p>'} />
        <input aria-label="Amount being edited" defaultValue="9876.00" />
      </AmountVisibilityProvider>
    );
    expectNoDisplayedMoney(view.container);
    expect(
      screen.getByRole('button', { name: 'Savings Amount hidden' }).getAttribute('title')
    ).toBe('Balance Amount hidden');
    expect(screen.getByRole('textbox').value).toBe('9876.00');
    fireEvent.click(screen.getByRole('button', { name: 'Show amounts' }));
    expect(screen.getByRole('button', { name: 'Savings ₱9,876.00' })).toBeTruthy();
    expect(view.container.textContent).toContain('₱250.00');
  });

  it('works even if local storage is blocked', () => {
    const storage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      }
    };
    render(
      <AmountVisibilityProvider storage={storage}>
        <WorkbookTopBar />
      </AmountVisibilityProvider>
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hide amounts' }));
    expect(screen.getByRole('button', { name: 'Show amounts' })).toBeTruthy();
  });

  it('reveals one occurrence, keeps its row inert and never saves a peek', () => {
    vi.useFakeTimers();
    const openRow = vi.fn();
    const storage = { getItem: () => 'true', setItem: vi.fn() };
    const { container } = render(
      <AmountVisibilityProvider storage={storage}>
        <WorkbookTopBar />
        <PrivateValue as="button" title="Balance ₱250" onClick={openRow}>
          Paid ₱250 of ₱250
        </PrivateValue>
        <PrivateValue as="strong" amount>
          {123}
        </PrivateValue>
      </AmountVisibilityProvider>
    );
    const [first, second, total] = screen.getAllByRole('button', { name: 'Amount hidden' });
    expect(container.innerHTML).not.toContain('₱250');
    fireEvent.click(first);
    expect(container.textContent).toContain('Paid ₱250 of ••••');
    expect(first.closest('button').title).toBe('Balance Amount hidden');
    fireEvent.keyDown(second, { key: 'Enter' });
    expect(container.textContent).toContain('Paid •••• of ₱250');
    fireEvent.keyDown(second, { key: ' ' });
    expectNoDisplayedMoney(container);
    expect(openRow).not.toHaveBeenCalled();
    fireEvent.click(total);
    expect(total.textContent).toBe('123');
    act(() => vi.advanceTimersByTime(AMOUNT_REVEAL_MS));
    expect(total.textContent).toBe('••••');
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Show amounts' })).toBeTruthy();
    fireEvent.click(first.closest('button'));
    expect(openRow).toHaveBeenCalledTimes(1);
  });

  it('shows a full long summary total without unmasking the adjacent summary or opening the card', () => {
    const open = vi.fn();
    const { container } = render(
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <WorkspaceFigure label="Assets" value="₱8,016,500,000.00" binding={{ onClick: open }} />
        <WorkspaceFigure label="Net worth" value="₱7,582,500,000.00" />
        <WorkspaceFigure label="Accounts" value="4" />
      </AmountVisibilityProvider>
    );
    expectNoDisplayedMoney(container);
    expect(screen.getByText('4')).toBeTruthy();
    const [assets, net] = screen.getAllByRole('button', { name: 'Amount hidden' });
    fireEvent.click(assets);
    expect(assets.textContent).toBe('₱8,016,500,000.00');
    expect(net.textContent).toBe('••••');
    expect(open).not.toHaveBeenCalled();
    fireEvent.keyDown(assets, { key: 'Escape' });
    expectNoDisplayedMoney(container);
  });

  it('uses a clickable chart target and keeps the enclosing transaction closed', () => {
    const select = vi.fn();
    const { container } = render(
      <AmountVisibilityProvider storage={{ getItem: () => 'true', setItem: vi.fn() }}>
        <svg onClick={select}>
          <PrivateValue
            as="text"
            x={48}
            y={22}
            chartBounds={{ x: 0, y: 10, width: 50, height: 20 }}
          >
            ₱42k
          </PrivateValue>
        </svg>
      </AmountVisibilityProvider>
    );
    const target = screen.getByRole('button', { name: 'Amount hidden' });
    expect(container.innerHTML).not.toContain('₱42k');
    fireEvent.click(target.querySelector('rect'));
    expect(container.querySelector('text').textContent).toBe('₱42k');
    expect(select).not.toHaveBeenCalled();
    fireEvent.keyDown(target, { key: 'Enter' });
    expectNoDisplayedMoney(container);
  });

  it('remasks on blur, escape, focus changes, value reuse and returning to private mode', () => {
    const storage = { getItem: () => 'true', setItem: vi.fn() };
    const content = (value) => (
      <AmountVisibilityProvider storage={storage}>
        <WorkbookTopBar />
        <PrivateValue>{value}</PrivateValue>
      </AmountVisibilityProvider>
    );
    const view = render(content('$7'));
    const peek = () => fireEvent.click(screen.getByRole('button', { name: 'Amount hidden' }));
    for (const dismiss of [
      () => fireEvent.blur(window),
      () => fireEvent.keyDown(document, { key: 'Escape' }),
      () => fireEvent.click(document.body),
      () => fireEvent(document, new Event('visibilitychange')),
      () => view.rerender(content('$23'))
    ]) {
      peek();
      expect(view.container.textContent).toContain('$7');
      dismiss();
      expectNoDisplayedMoney(view.container);
    }
    peek();
    fireEvent.click(screen.getByRole('button', { name: 'Show amounts' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide amounts' }));
    expectNoDisplayedMoney(view.container);
  });
});
