import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React from 'react';

import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { formatTransactionMoney } from './transaction-row-presentation.js';
import { SearchField } from '../../shared/SearchField.jsx';

import { useActionBindings } from '../../shared/action-binding.jsx';
import { CategorizedSelect } from '../../shared/CategorizedSelect.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

const LEDGER_TYPE_OPTIONS = Object.freeze([
  { value: 'all', label: 'All transactions', icon: 'select_all' },
  { value: 'income', label: 'Income', icon: 'arrow_upward' },
  { value: 'expense', label: 'Expenses', icon: 'arrow_downward' },
  { value: 'transfer', label: 'Transfers', icon: 'sync_alt' }
]);

const LEDGER_SORT_OPTIONS = Object.freeze([
  { value: 'date', label: 'Date' },
  { value: 'amount', label: 'Amount' },
  { value: 'description', label: 'Description' },
  { value: 'account', label: 'Account' },
  { value: 'category', label: 'Category' },
  { value: 'type', label: 'Type' }
]);

function asObject(value) {
  return value && typeof value === 'object' ? value : {};
}

function isoToDay(value) {
  const stamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(stamp) ? Math.round(stamp / 86400000) : 0;
}

function RangeSlider({ label, min, max, low, high, step = 1, onLow, onHigh, format }) {
  const safeMax = Math.max(min + step, max);
  const lowPercent = ((low - min) / (safeMax - min)) * 100;
  const highPercent = ((high - min) / (safeMax - min)) * 100;
  return (
    <div className="field ledger-range-field">
      <div className="ledger-range-heading">
        <PrivateValue as="label">{label}</PrivateValue>
        <PrivateValue as="span">
          {format(low)} <span aria-hidden="true">–</span> {format(high)}
        </PrivateValue>
      </div>
      <PrivateValue
        as="div"
        className="ledger-dual-range"
        style={{ '--range-start': `${lowPercent}%`, '--range-end': `${highPercent}%` }}
      >
        <div className="ledger-range-track" />
        <input
          aria-label={`Minimum ${label.toLowerCase()}`}
          aria-valuetext={format(low)}
          disabled={min === max}
          max={safeMax}
          min={min}
          onChange={onLow}
          step={step}
          type="range"
          value={low}
        />
        <input
          aria-label={`Maximum ${label.toLowerCase()}`}
          aria-valuetext={format(high)}
          disabled={min === max}
          max={safeMax}
          min={min}
          onChange={onHigh}
          step={step}
          type="range"
          value={high}
        />
      </PrivateValue>
    </div>
  );
}

function DateRangeFilter({ filters, range }) {
  const actions = useActionBindings();
  const bounds = asObject(range);
  if (!bounds.min || !bounds.max) return null;
  const min = isoToDay(bounds.min);
  const max = isoToDay(bounds.max);
  const low = filters.start ? isoToDay(filters.start) : min;
  const high = filters.end ? isoToDay(filters.end) : max;
  const lowBinding = actions.change('set-ledger-filter-start-day');
  const highBinding = actions.change('set-ledger-filter-end-day');
  return (
    <RangeSlider
      label="Date range"
      min={min}
      max={max}
      low={low}
      high={high}
      format={(day) =>
        new Intl.DateTimeFormat('en-US', {
          month: 'short',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC'
        }).format(new Date(day * 86400000))
      }
      onLow={(event) => {
        event.currentTarget.value = String(Math.min(Number(event.currentTarget.value), high));
        lowBinding.onChange?.(event);
      }}
      onHigh={(event) => {
        event.currentTarget.value = String(Math.max(Number(event.currentTarget.value), low));
        highBinding.onChange?.(event);
      }}
    />
  );
}

function AmountRangeFilter({ filters, range }) {
  const actions = useActionBindings();
  const bounds = asObject(range);
  const min = Number(bounds.min) || 0;
  const max = Math.max(min + 1, Number(bounds.max) || 1);
  const low = filters.minAmount === '' ? min : Number(filters.minAmount);
  const high = filters.maxAmount === '' ? max : Number(filters.maxAmount);
  const lowBinding = actions.change('set-ledger-filter-min-amount');
  const highBinding = actions.change('set-ledger-filter-max-amount');
  const currency = bounds.currency || 'PHP';
  return (
    <RangeSlider
      label="Amount range"
      min={min}
      max={max}
      low={low}
      high={high}
      step={Number(bounds.step) || 1}
      format={(value) =>
        new Intl.NumberFormat('en-US', {
          style: 'currency',
          currency,
          maximumFractionDigits: 0
        }).format(value)
      }
      onLow={(event) => {
        event.currentTarget.value = String(Math.min(Number(event.currentTarget.value), high));
        lowBinding.onChange?.(event);
      }}
      onHigh={(event) => {
        event.currentTarget.value = String(Math.max(Number(event.currentTarget.value), low));
        highBinding.onChange?.(event);
      }}
    />
  );
}

function FilterFields({ filters, options }) {
  const actions = useActionBindings();
  const data = asObject(filters);
  const lists = asObject(options);
  return (
    <>
      <div className="field">
        <label htmlFor="ledger-filter-account">Account</label>
        <CavalrySelect
          aria-label="Account"
          id="ledger-filter-account"
          leadingIcon="account_balance_wallet"
          name="accountId"
          options={[
            { value: '', label: 'All accounts', icon: 'select_all' },
            ...asArray(lists.accounts).map((option) => ({
              value: option.value,
              label: option.label,
              icon: option.icon || 'account_balance_wallet'
            }))
          ]}
          placeholder="All accounts"
          value={data.accountId || ''}
          {...actions.change('set-ledger-filter-account')}
        />
      </div>
      <div className="field">
        <label htmlFor="ledger-filter-category">Category</label>
        <CategorizedSelect
          aria-label="Filter transactions by category"
          clearLabel="All categories"
          id="ledger-filter-category"
          name="categoryId"
          options={lists.categories}
          placeholder="All categories"
          value={data.categoryId || ''}
          {...actions.change('set-ledger-filter-category')}
        />
      </div>
      <div className="field">
        <label htmlFor="ledger-filter-type">Type</label>
        <CavalrySelect
          aria-label="Type"
          id="ledger-filter-type"
          options={LEDGER_TYPE_OPTIONS}
          value={data.type || 'all'}
          {...actions.change('set-ledger-type')}
        />
      </div>
      <DateRangeFilter filters={data} range={lists.dateRange} />
      <AmountRangeFilter filters={data} range={lists.amountRange} />
      <div className="field">
        <label htmlFor="ledger-sort-key">Sort by</label>
        <CavalrySelect
          aria-label="Sort by"
          id="ledger-sort-key"
          options={LEDGER_SORT_OPTIONS}
          showLeadingIcon={false}
          value={data.sortKey || 'date'}
          {...actions.change('set-ledger-sort-key')}
        />
      </div>
    </>
  );
}

export function LedgerFilterContext({ filters = {}, options = {} }) {
  const actions = useActionBindings();
  const field = (items, id) => asArray(items).find((item) => item.value === id)?.label || id;
  const price = (value) => formatTransactionMoney(value, options.amountRange?.currency);
  const filtersInUse = [
    ['account', 'Account', filters.accountId, () => field(options.accounts, filters.accountId)],
    [
      'category',
      'Category',
      filters.categoryId,
      () => field(options.categories, filters.categoryId)
    ],
    ['start', 'From', filters.start, () => filters.start],
    ['end', 'Through', filters.end, () => filters.end],
    ['min-amount', 'At least', filters.minAmount, () => price(filters.minAmount)],
    ['max-amount', 'Up to', filters.maxAmount, () => price(filters.maxAmount)]
  ].filter(([, , value]) => value != null && value !== '');
  if (!filtersInUse.length) return null;
  return (
    <div className="ledger-context" role="group" aria-label="Applied filters">
      {filtersInUse.map(([key, label, , copy]) => (
        <PrivateValue
          as="button"
          key={key}
          type="button"
          aria-label={`Clear ${label.toLowerCase()} filter`}
          {...actions.action('set-ledger-filter-' + key, { value: '' })}
        >
          <span>{label}</span> {copy()} <Icon name="close" />
        </PrivateValue>
      ))}
    </div>
  );
}

export function InlineFilterToolbar({
  filters,
  filterOpen,
  activeFilterCount,
  triggerRef,
  onToggleFilters
}) {
  const actions = useActionBindings();
  const data = asObject(filters);
  return (
    <div className="transaction-filter-toolbar">
      <SearchField
        className="transaction-search-control"
        label="Search transactions"
        clearLabel="Clear transaction search"
        id="ledger-filter-search"
        name="search"
        placeholder="Search transactions"
        title="Search descriptions, categories and accounts"
        value={data.search || ''}
        onClear={actions.action('set-ledger-filter-search', { value: '' }).onClick}
        {...actions.change('set-ledger-filter-search')}
      />
      <button
        aria-controls={filterOpen ? 'ledger-filter-panel' : undefined}
        aria-expanded={filterOpen}
        className="btn transaction-filter-button"
        ref={triggerRef}
        type="button"
        onClick={onToggleFilters}
      >
        <Icon name="filter_alt" />
        Filters
        {activeFilterCount ? (
          <PrivateValue as="span" className="filter-count">
            {activeFilterCount}
          </PrivateValue>
        ) : null}
      </button>
      <PrivateValue
        as="button"
        className="btn transaction-sort-button"
        type="button"
        {...actions.action('toggle-ledger-sort-direction')}
        aria-label={data.sortDirection === 'asc' ? 'Sort descending' : 'Sort ascending'}
      >
        <Icon name={data.sortDirection === 'asc' ? 'arrow_upward' : 'arrow_downward'} />
        {LEDGER_SORT_OPTIONS.find(({ value }) => value === data.sortKey)?.label || 'Date'}
      </PrivateValue>
      <button
        className="btn transaction-reset-button"
        disabled={
          !activeFilterCount &&
          (data.sortKey || 'date') === 'date' &&
          (data.sortDirection || 'desc') === 'desc'
        }
        type="button"
        {...actions.action('reset-ledger-filter')}
      >
        Reset
      </button>
    </div>
  );
}

// These panes are non-modal. Move into a newly opened pane (which can stack
// below the table), but allow Tab to leave it without closing it.
export function useLedgerPanel(triggerRef, closeAction) {
  const actions = useActionBindings();
  const panelRef = React.useRef(null);
  React.useEffect(() => {
    panelRef.current?.focus();
  }, []);
  function close(event, action = closeAction) {
    triggerRef?.current?.focus();
    actions.action(action).onClick?.(event);
  }
  return {
    close,
    panelProps: {
      ref: panelRef,
      tabIndex: -1,
      onKeyDown(event) {
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        close(event);
      }
    }
  };
}

export function FilterSidePanel({ filters, options, activeFilterCount, triggerRef }) {
  const { close, panelProps } = useLedgerPanel(triggerRef, 'toggle-ledger-filter');
  return (
    <aside
      {...panelProps}
      aria-label="Transaction filters"
      className="transaction-side-panel transaction-filter-panel"
      id="ledger-filter-panel"
    >
      <div className="transaction-side-panel-header">
        <div>
          <h2>Filters</h2>
          <PrivateValue as="small" role="status">
            {activeFilterCount
              ? `${activeFilterCount} active filter${activeFilterCount === 1 ? '' : 's'}`
              : 'Refine your view'}
          </PrivateValue>
        </div>
        <button aria-label="Close filters" className="btn btn-icon" type="button" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      <div className="transaction-side-panel-content" id="ledger-filter-form">
        <FilterFields filters={filters} options={options} />
      </div>
      <div className="transaction-side-panel-actions">
        <button
          className="btn btn-ghost"
          type="button"
          onClick={(event) => close(event, 'reset-ledger-filter')}
        >
          Clear all
        </button>
        <button className="btn btn-primary" type="button" onClick={close}>
          Apply Filters
        </button>
      </div>
    </aside>
  );
}

export function TypeTabs({ activeType }) {
  const actions = useActionBindings();
  const types = [
    ['all', 'All Transactions'],
    ['income', 'Income'],
    ['expense', 'Expenses'],
    ['transfer', 'Transfers']
  ];
  return (
    <div className="pill-tabs" role="group" aria-label="Transaction type">
      {types.map(([type, label]) => (
        <PrivateValue
          as="button"
          key={type}
          aria-pressed={activeType === type}
          className={activeType === type ? 'active' : ''}
          type="button"
          {...actions.action('set-ledger-type', { ledgerType: type })}
        >
          {label}
        </PrivateValue>
      ))}
    </div>
  );
}

const PAGE_SIZE_OPTIONS = Object.freeze([
  { value: '12', label: '12' },
  { value: '25', label: '25' },
  { value: '50', label: '50' }
]);

export function Pagination({ pagination }) {
  const data = asObject(pagination);
  const actions = useActionBindings();
  if (!data.visible) {
    return null;
  }
  return (
    <div className="table-pagination">
      <button
        className="btn"
        type="button"
        {...actions.action('ledger-prev-page')}
        disabled={data.currentPage <= 1}
      >
        <Icon name="chevron_left" />
        Previous
      </button>
      {data.currentPage > 1 ? (
        <button className="btn" type="button" {...actions.action('ledger-first-page')}>
          <Icon name="first_page" />
          Page 1
        </button>
      ) : null}
      <PrivateValue as="span" className="table-page-copy" role="status">
        {data.copy}
      </PrivateValue>
      <span className="rows-per-page">
        Rows per page:
        <CavalrySelect
          aria-label="Transaction rows per page"
          options={PAGE_SIZE_OPTIONS}
          showLeadingIcon={false}
          value={String(data.pageSize || 12)}
          {...actions.change('set-ledger-page-size', {}, { valueType: 'number' })}
        />
      </span>
      <button
        className="btn"
        type="button"
        {...actions.action('ledger-next-page')}
        disabled={data.currentPage >= data.totalPages}
      >
        Next
        <Icon name="chevron_right" />
      </button>
    </div>
  );
}
