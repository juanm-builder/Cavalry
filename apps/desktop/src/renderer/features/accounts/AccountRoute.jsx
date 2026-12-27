import { WorkspaceHeader, WorkspaceFigure } from '../../shared/WorkspaceHeader.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import { formatUiDateTime } from '../../shared/date-format.js';
import { localDateKey } from '../../platform/ports.js';
import { CavalryIcon } from '../../shared/CavalryIcon.jsx';
import { ActionMenu } from '../../shared/ActionMenu.jsx';
import { SearchField } from '../../shared/SearchField.jsx';

import { ActionBindingProvider, useActionBindings } from '../../shared/action-binding.jsx';
import {
  ACCOUNT_ACTIONS,
  buildAccountsFeatureModel,
  executeAccountCommand
} from './account-controller.js';
import {
  AccountConfirmationModal,
  AccountCreateWizard,
  AccountCurrencyRepairModal,
  AccountStatementModal
} from './AccountModals.jsx';
import { AccountEditModal } from './AccountEditModal.jsx';
import { AccountTransactionDetailModal } from './AccountTransactionDetailModal.jsx';
import { CavalrySelect } from '../../shared/CavalrySelect.jsx';
import { InstitutionMark } from '../../shared/InstitutionSelect.jsx';
import { useCollectionViewPreference } from '../../shared/use-collection-view-preference.js';

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function withClick(binding, callback) {
  const boundClick = binding?.onClick;
  return {
    ...(binding || {}),
    onClick(event) {
      boundClick?.(event);
      callback?.(event);
    }
  };
}

const ACCOUNT_TYPE_FILTERS = Object.freeze([
  { value: 'all', label: 'All Types', icon: 'select_all' },
  { value: 'bank', label: 'Bank', icon: 'account_balance' },
  { value: 'cash', label: 'Cash', icon: 'payments' },
  { value: 'wallet', label: 'E-Wallet', icon: 'account_balance_wallet' },
  { value: 'credit_card', label: 'Credit Card', icon: 'credit_card' },
  { value: 'investment', label: 'Investment', icon: 'trending_up' },
  { value: 'liability', label: 'Liability', icon: 'request_quote' },
  { value: 'other_asset', label: 'Other Asset', icon: 'savings' }
]);

const ACCOUNT_GROUPS = Object.freeze([
  { key: 'asset', label: 'Assets', hint: 'What you own' },
  { key: 'liability', label: 'Liabilities', hint: 'What you owe' }
]);

function AccountCard({ row, index, total, groupLabel, view, actions, onSelect }) {
  const payload = { accountId: row.id };
  const accountKind = row.contextKind || row.subtype;
  const accessibleLabel = [
    ...new Set(
      [
        `Open ${row.name} account`,
        groupLabel,
        row.typeLabel,
        row.institution,
        row.balanceCell?.copy ? `Balance ${row.balanceCell.copy}` : '',
        row.activityCopy,
        row.isArchived ? 'Archived' : '',
        `${index + 1} of ${total}`
      ].filter(Boolean)
    )
  ].join(', ');
  const meta = [
    ...new Set([row.typeLabel, row.institution, row.isArchived ? 'Archived' : ''].filter(Boolean))
  ].join(' · ');
  return (
    <article
      className={`account-list-card${row.isArchived ? ' is-archived' : ''}${
        row.isSelected ? ' is-selected' : ''
      }`}
      data-account-group={row.group || 'asset'}
      data-account-id={row.id}
      data-account-kind={accountKind}
      role="listitem"
      style={row.institutionColor ? { '--account-brand': row.institutionColor } : undefined}
    >
      <PrivateValue
        as="button"
        aria-current={row.isSelected ? 'true' : undefined}
        aria-label={accessibleLabel}
        className="account-list-card-main"
        type="button"
        {...withClick(actions.action('select-account', payload), (event) =>
          onSelect(row.id, event)
        )}
      >
        <InstitutionMark
          className={`mini-icon ${row.tone || 'info'}`}
          fallbackIcon={row.icon || 'account_balance'}
          institutionId={row.logoMode === 'icon' ? '' : row.institutionId}
        />
        <span className="account-list-card-copy">
          <PrivateValue as="strong">{row.name}</PrivateValue>
          <PrivateValue as="small">{meta}</PrivateValue>
        </span>
        <span className="account-list-card-financial">
          <PrivateValue as="b" className={`amount ${row.balanceCell?.tone || ''}`}>
            {row.balanceCell?.copy}
          </PrivateValue>
          <PrivateValue as="small" className={row.activityTone || 'info'}>
            {row.activityCopy}
          </PrivateValue>
        </span>
        {view === 'grid' ? (
          <>
            <span className="account-card-currency">{row.balanceCurrency || row.currency}</span>
            {accountKind === 'credit_card' ? (
              <span aria-hidden="true" className="account-card-chip" />
            ) : null}
            {row.isSelected ? <Icon className="account-card-selected" name="check" /> : null}
          </>
        ) : null}
        {view === 'list' ? (
          <Icon className="account-list-card-chevron" name="chevron_right" />
        ) : null}
      </PrivateValue>
    </article>
  );
}

function AccountCreateSlot({ view, createBinding }) {
  return (
    <article className="account-create-slot" role="listitem">
      <button
        className={view === 'grid' ? 'account-create-card' : 'account-create-entry'}
        type="button"
        {...createBinding}
      >
        <Icon name="add" />
        <span>
          <strong>Create account</strong>
          <small>Add a new account to track balances and transactions</small>
        </span>
      </button>
    </article>
  );
}

function AccountCollection({
  rows,
  view,
  actions,
  createBinding,
  onSelect,
  onClearFilters,
  emptyCopy = 'No accounts yet.'
}) {
  const listClassName = view === 'grid' ? 'account-card-grid' : 'account-compact-list';
  // Assets and liabilities read as different kinds of money, so they get their
  // own labelled bands instead of one undifferentiated run of cards.
  const groups = ACCOUNT_GROUPS.map((group) => ({
    ...group,
    rows: rows.filter((row) => (row.group === 'liability' ? 'liability' : 'asset') === group.key)
  })).filter((group) => group.rows.length);
  if (!groups.length) {
    return (
      <div className="account-collection" data-account-view={view}>
        <div className={listClassName} role="list">
          <AccountCreateSlot createBinding={createBinding} view={view} />
          <div className="account-empty-register" role="listitem">
            <div className="empty-state compact-empty">
              <Icon name="account_balance" />
              <PrivateValue as="strong">{emptyCopy}</PrivateValue>
              {onClearFilters ? (
                <button className="btn" type="button" onClick={onClearFilters}>
                  Clear account filters
                </button>
              ) : null}
            </div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="account-collection" data-account-view={view}>
      {groups.map((group, groupIndex) => (
        <PrivateValue
          as="section"
          aria-label={group.label}
          className="account-group"
          key={group.key}
        >
          <header className="account-group-heading">
            <PrivateValue as="h4">{group.label}</PrivateValue>
            <PrivateValue as="span" className="account-group-count">
              {group.rows.length} account{group.rows.length === 1 ? '' : 's'}
            </PrivateValue>
            <PrivateValue as="small">{group.hint}</PrivateValue>
          </header>
          <div className={listClassName} role="list">
            {groupIndex === 0 ? (
              <AccountCreateSlot createBinding={createBinding} view={view} />
            ) : null}
            {group.rows.map((row, index) => (
              <AccountCard
                actions={actions}
                groupLabel={group.label}
                index={index}
                key={row.id}
                onSelect={onSelect}
                row={row}
                total={group.rows.length}
                view={view}
              />
            ))}
          </div>
        </PrivateValue>
      ))}
    </div>
  );
}

function compactMoney(value, currency) {
  const amount = Number(value) || 0;
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: currency || 'PHP',
      notation: 'compact',
      maximumFractionDigits: Math.abs(amount) >= 1000 ? 1 : 2
    }).format(amount);
  } catch (_error) {
    return String(Math.round(amount));
  }
}

// Axis steps land on 1/2/5 x a power of ten so the labels read as round money
// instead of whatever the padded data extent happened to be.
function niceStep(raw) {
  if (!(raw > 0)) return 1;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const residual = raw / magnitude;
  const factor = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10;
  return factor * magnitude;
}

function shortAxisDate(value) {
  const source = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(source)) return source;
  const timestamp = Date.parse(source);
  if (!Number.isFinite(timestamp)) return source;
  try {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC'
    }).format(new Date(timestamp));
  } catch (_error) {
    return source;
  }
}

function AccountHistoryVisual({
  rows = [],
  currency = 'PHP',
  group = 'asset',
  emptyCopy = 'No account history yet.',
  onSelectTransaction
}) {
  const chartRows = rows.slice(0, 8).reverse();
  if (!chartRows.length) {
    return (
      <div className="account-history-visual empty">
        <div className="account-history-empty">
          <Icon name="timeline" />
          <PrivateValue as="strong">{emptyCopy}</PrivateValue>
        </div>
      </div>
    );
  }
  const width = 360;
  const height = 178;
  const padLeft = 54;
  const padRight = 14;
  const padTop = 16;
  const padBottom = 16;
  const plotHeight = height - padTop - padBottom;
  const balances = chartRows.map((row) => Number(row.runningBalance) || 0);
  // The axis frames the range the balance actually moved through. Forcing zero
  // into view flattened every busy account into a straight line near the top.
  const rawMin = Math.min(...balances);
  const rawMax = Math.max(...balances);
  const headroom = Math.max((rawMax - rawMin) * 0.2, Math.abs(rawMax) * 0.04, 1);
  const step = niceStep((rawMax - rawMin + headroom * 2) / 2);
  const minBalance = Math.floor((rawMin - headroom) / step) * step;
  const maxBalance = Math.ceil((rawMax + headroom) / step) * step;
  const spread = Math.max(step, maxBalance - minBalance);
  const toY = (value) => padTop + ((maxBalance - value) / spread) * plotHeight;
  const zeroY = toY(0);
  const areaBaseY = Math.min(height - padBottom, Math.max(padTop, zeroY));
  const ticks = [];
  for (let value = maxBalance; value >= minBalance - step / 2; value -= step) {
    ticks.push({ value, y: toY(value), copy: compactMoney(value, currency) });
    if (ticks.length >= 6) break;
  }
  const points = chartRows.map((row, index) => ({
    row,
    x:
      chartRows.length === 1
        ? padLeft + (width - padLeft - padRight) / 2
        : padLeft + (width - padLeft - padRight) * (index / (chartRows.length - 1)),
    y: toY(Number(row.runningBalance) || 0),
    tone: row.balanceTone || 'neutral'
  }));
  const linePath = points
    .map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(1)} ${point.y.toFixed(1)}`)
    .join(' ');
  const areaPath = `${linePath} L${points.at(-1).x.toFixed(1)} ${areaBaseY.toFixed(1)} L${points[0].x.toFixed(1)} ${areaBaseY.toFixed(1)} Z`;
  const netChange = balances.at(-1) - balances[0];
  // A climbing liability is bad news even though the number went up, so the
  // trend follows the same rule the account rows use for balance tone.
  const risingIsHealthy = group !== 'liability';
  const trend = netChange === 0 ? 'neutral' : netChange > 0 === risingIsHealthy ? 'good' : 'bad';
  const gradientId = `account-history-fill-${points.length}-${Math.round(zeroY)}`;
  return (
    <div className="account-history-visual" data-trend={trend}>
      <div className="account-history-plot">
        <svg
          aria-label="Recent account balance history"
          className="account-history-chart"
          role="group"
          viewBox={`0 0 ${width} ${height}`}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" x2="0" y1="0" y2="1">
              <stop className="account-history-fill-top" offset="0%" />
              <stop className="account-history-fill-bottom" offset="100%" />
            </linearGradient>
          </defs>
          {ticks.map((tick) => (
            <g className="account-history-tick" key={`tick-${tick.y.toFixed(2)}`}>
              <path
                className="account-history-grid"
                d={`M${padLeft} ${tick.y.toFixed(1)}H${width - padRight}`}
              />
              <PrivateValue
                as="text"
                chartBounds={{ x: 0, y: tick.y - 12, width: padLeft - 5, height: 24 }}
                className="account-history-tick-label"
                dominantBaseline="middle"
                textAnchor="end"
                x={padLeft - 8}
                y={tick.y.toFixed(1)}
              >
                {tick.copy}
              </PrivateValue>
            </g>
          ))}
          {zeroY > padTop && zeroY < height - padBottom ? (
            <path
              className="account-history-baseline"
              d={`M${padLeft} ${zeroY.toFixed(1)}H${width - padRight}`}
            />
          ) : null}
          <path
            className="account-history-area"
            d={areaPath}
            style={{ fill: `url(#${gradientId})` }}
          />
          <path className="account-history-line" d={linePath} />
          {points.map((point, index) => {
            const tooltipWidth = 154;
            const tooltipHeight = 72;
            const tooltipX = Math.max(
              4,
              Math.min(width - tooltipWidth - 4, point.x - tooltipWidth / 2)
            );
            const tooltipY =
              point.y < height / 2
                ? Math.min(height - tooltipHeight - 4, point.y + 14)
                : Math.max(4, point.y - tooltipHeight - 14);
            const description = point.row.description || 'Transaction';
            const shortDescription =
              description.length > 23 ? `${description.slice(0, 22)}…` : description;
            const isLatest = index === points.length - 1;
            return (
              <PrivateValue
                as="g"
                aria-label={`${point.row.date}: ${description}, ${point.row.changeCopy || 'change unavailable'}, balance ${point.row.balanceCopy}`}
                aria-haspopup="dialog"
                className="account-history-interactive-point"
                key={`${point.row.transactionId}-${point.x}`}
                onClick={(event) => onSelectTransaction?.(point.row, event.currentTarget)}
                onKeyDown={(event) => {
                  if (event.key !== 'Enter' && event.key !== ' ') return;
                  event.preventDefault();
                  onSelectTransaction?.(point.row, event.currentTarget);
                }}
                role="button"
                tabIndex="0"
              >
                <circle
                  className="account-history-hit-area"
                  cx={point.x.toFixed(1)}
                  cy={point.y.toFixed(1)}
                  r="12"
                />
                <circle
                  className={`account-history-dot ${point.tone}${isLatest ? ' is-latest' : ''}`}
                  cx={point.x.toFixed(1)}
                  cy={point.y.toFixed(1)}
                  r={isLatest ? '5' : '3.6'}
                />
                <g
                  aria-hidden="true"
                  className="account-history-svg-tooltip"
                  transform={`translate(${tooltipX.toFixed(1)} ${tooltipY.toFixed(1)})`}
                >
                  <rect height={tooltipHeight} rx="6" width={tooltipWidth} />
                  <PrivateValue as="text" className="account-history-svg-title" x="10" y="17">
                    {shortDescription}
                  </PrivateValue>
                  <PrivateValue as="text" className="account-history-svg-date" x="10" y="30">
                    {point.row.date}
                  </PrivateValue>
                  <text className="account-history-svg-label" x="10" y="48">
                    Change
                  </text>
                  <PrivateValue
                    as="text"
                    chartBounds={{
                      x: 56,
                      y: 37,
                      width: tooltipWidth - 60,
                      height: 15,
                      tooltip: true
                    }}
                    className={`account-history-svg-value ${point.row.changeTone || 'neutral'}`}
                    textAnchor="end"
                    x={tooltipWidth - 10}
                    y="48"
                  >
                    {point.row.changeCopy || '—'}
                  </PrivateValue>
                  <text className="account-history-svg-label" x="10" y="63">
                    Balance
                  </text>
                  <PrivateValue
                    as="text"
                    chartBounds={{
                      x: 56,
                      y: 52,
                      width: tooltipWidth - 60,
                      height: 15,
                      tooltip: true
                    }}
                    className="account-history-svg-value"
                    textAnchor="end"
                    x={tooltipWidth - 10}
                    y="63"
                  >
                    {point.row.balanceCopy}
                  </PrivateValue>
                </g>
              </PrivateValue>
            );
          })}
        </svg>
      </div>
      <div className="account-history-summary">
        <PrivateValue as="span">{shortAxisDate(points[0].row.date)}</PrivateValue>
        <PrivateValue as="strong">{points.at(-1).row.balanceCopy || ''}</PrivateValue>
        <PrivateValue as="span">{shortAxisDate(points.at(-1).row.date)}</PrivateValue>
      </div>
    </div>
  );
}

function AccountDetailMenu({ selected, actions, onOpenModal }) {
  if (selected.isSystem && !selected.canCheckStatement) return null;
  return (
    <ActionMenu className="account-detail-menu">
      <summary
        aria-label="More account options"
        className="btn btn-icon"
        title="More account options"
      >
        <Icon name="more_vert" />
      </summary>
      <div className="account-detail-menu-popover action-menu-popover">
        {selected.canCheckStatement ? (
          <button
            className="account-detail-menu-item"
            onClick={(event) => {
              event.currentTarget.closest('details')?.removeAttribute('open');
              onOpenModal('statement', selected);
            }}
            type="button"
          >
            <Icon name="receipt_long" /> Check statement
          </button>
        ) : null}
        {!selected.isSystem ? (
          <>
            <PrivateValue
              as="button"
              className="account-detail-menu-item"
              type="button"
              {...withClick(
                actions.action(selected.isArchived ? 'restore-account' : 'archive-account', {
                  accountId: selected.id
                }),
                () => onOpenModal(selected.isArchived ? 'restore' : 'archive', selected)
              )}
            >
              <Icon name={selected.isArchived ? 'unarchive' : 'archive'} />
              {selected.isArchived ? 'Restore Account' : 'Archive Account'}
            </PrivateValue>
            <button
              className="account-detail-menu-item danger"
              type="button"
              {...withClick(actions.action('delete-account', { accountId: selected.id }), () =>
                onOpenModal('delete', selected)
              )}
            >
              <Icon name="delete" /> Delete Account
            </button>
          </>
        ) : null}
      </div>
    </ActionMenu>
  );
}

function AccountDetail({
  selected,
  historyBinding,
  editBinding,
  onEdit,
  actions,
  onOpenModal,
  onSelectTransaction
}) {
  if (!selected)
    return (
      <div className="empty-state compact-empty">
        <strong>Select or add an account.</strong>
      </div>
    );
  return (
    <>
      <div className="selected-account-hero">
        <span className={`selected-account-mark ${selected.tone || 'info'}`}>
          <InstitutionMark
            fallbackIcon={selected.icon || 'account_balance'}
            institutionId={selected.logoMode === 'icon' ? '' : selected.institutionId}
          />
        </span>
        <div className="selected-account-copy">
          <PrivateValue as="h3">{selected.name}</PrivateValue>
          <PrivateValue as="small">{selected.institution}</PrivateValue>
        </div>
        <AccountDetailMenu
          key={selected.id}
          actions={actions}
          onOpenModal={onOpenModal}
          selected={selected}
        />
      </div>
      <div className="selected-account-balance">
        <PrivateValue as="b" className={`amount ${selected.balanceTone || ''}`}>
          {selected.balanceCopy}
        </PrivateValue>
        <PrivateValue as="span">{selected.balanceLabel || 'Current Balance'}</PrivateValue>
      </div>
      {selected.hasCurrencyIntegrityIssue ? (
        <PrivateValue
          as="div"
          className="panel-note status-bad account-currency-integrity"
          role="alert"
        >
          <strong>Account currency needs review.</strong>
          <br />
          {selected.currencyIntegrityCopy}
          <br />
          <PrivateValue as="small">
            The book balance above is shown in {selected.balanceCurrency} so Cavalry does not
            silently revalue mixed historical postings.
          </PrivateValue>
          {selected.canRepairCurrency ? (
            <div className="modal-actions">
              <button
                className="btn"
                onClick={() => onOpenModal('repair-currency', selected)}
                type="button"
              >
                <Icon name="verified_user" /> Review Safe Repair
              </button>
            </div>
          ) : null}
        </PrivateValue>
      ) : null}
      <div className="selected-account-actions">
        <button className="btn account-primary-action" type="button" {...historyBinding}>
          <Icon name="receipt_long" /> View Transactions
        </button>
        {!selected.isSystem ? (
          <button className="btn" type="button" {...withClick(editBinding, onEdit)}>
            <Icon name="edit" /> Edit Account
          </button>
        ) : null}
      </div>
      {selected.latestStatement ? (
        <div className="panel-note" aria-label="Last checked statement">
          <strong>Last checked statement</strong>
          <PrivateValue as="div">
            {formatUiDateTime(selected.latestStatement.date)} ·{' '}
            {selected.latestStatement.balanceCopy}
          </PrivateValue>
          <PrivateValue
            as="small"
            className={selected.latestStatement.matches ? 'good' : 'status-warn'}
          >
            {selected.latestStatement.status}
          </PrivateValue>
        </div>
      ) : null}
      {selected.changeCopy ? (
        <div className={`selected-account-delta ${selected.changeTone || ''}`}>
          <PrivateValue as="span">{selected.changeCopy}</PrivateValue>
          <PrivateValue as="small">
            {selected.changePercentCopy || selected.activityLabel}
          </PrivateValue>
        </div>
      ) : null}
      <div className="reference-card-title account-subtitle-row">
        <h3>Balance History</h3>
        <PrivateValue as="span" className="tag">
          {selected.asOfLabel}
        </PrivateValue>
      </div>
      <AccountHistoryVisual
        currency={selected.balanceCurrency || selected.currency}
        group={selected.group}
        onSelectTransaction={onSelectTransaction}
        rows={asArray(selected.historyRows)}
      />
      <div className="account-detail-grid">
        <span>Account Type</span>
        <PrivateValue as="b">{selected.typeLabel}</PrivateValue>
        <span>Institution</span>
        <PrivateValue as="b">{selected.institutionName || '—'}</PrivateValue>
        <span>Opened</span>
        <PrivateValue as="b">{selected.openedDate || 'Not set'}</PrivateValue>
        <span>Currency</span>
        <PrivateValue as="b">{selected.currency}</PrivateValue>
        {selected.hasCurrencyIntegrityIssue ? (
          <>
            <span>Ledger Postings</span>
            <PrivateValue as="b">
              {asArray(selected.postingCurrencies).join(', ') || 'Missing currency data'}
            </PrivateValue>
          </>
        ) : null}
        <span>Status</span>
        <PrivateValue as="b">{selected.isArchived ? 'Archived' : 'Active'}</PrivateValue>
        <span>Notes</span>
        <PrivateValue as="b">{selected.note || '—'}</PrivateValue>
      </div>
    </>
  );
}

function AccountRouteController({
  model,
  workbook,
  onAction,
  onCommandResult,
  commandExecutor,
  services,
  initialShowArchived = false,
  initialSelectedAccountId = '',
  createRequestId = 0,
  onCreateRequestHandled,
  asOfDate = '',
  asOfLabel = '',
  viewPreferenceStorage
}) {
  const actions = useActionBindings();
  const [showArchived, setShowArchived] = useState(() =>
    Boolean(model?.showArchived || initialShowArchived)
  );
  const detailRef = React.useRef(null);
  const selectionRef = React.useRef(null);
  const [selectedAccountId, setSelectedAccountId] = useState(
    () => model?.selectedAccount?.id || initialSelectedAccountId
  );
  const [accountSearch, setAccountSearch] = useState('');
  const [accountTypeFilter, setAccountTypeFilter] = useState('all');
  const accountFiltersActive = Boolean(accountSearch.trim() || accountTypeFilter !== 'all');
  const [accountView, setAccountView] = useCollectionViewPreference(
    'accounts',
    viewPreferenceStorage
  );
  const [modal, setModal] = useState(null);
  const [transactionDetail, setTransactionDetail] = useState(null);
  const transactionDetailTrigger = useRef(null);
  const transactionDetailWasOpen = useRef(false);
  const activeModal =
    modal || (createRequestId ? { kind: 'create', account: null, error: '' } : null);
  const resolvedModel = useMemo(
    () =>
      workbook
        ? buildAccountsFeatureModel(workbook, {
            showArchived,
            selectedAccountId,
            asOfDate,
            asOfLabel
          })
        : model || {},
    [asOfDate, asOfLabel, model, selectedAccountId, showArchived, workbook]
  );
  const allRows = asArray(resolvedModel.accountRows);
  const rows = allRows.filter((row) => {
    if (!(showArchived || !row.isArchived)) return false;
    if (
      accountTypeFilter !== 'all' &&
      row.subtype !== accountTypeFilter &&
      row.contextKind !== accountTypeFilter &&
      row.group !== accountTypeFilter
    )
      return false;
    const query = accountSearch.trim().toLowerCase();
    if (!query) return true;
    return [row.name, row.typeLabel, row.institution].some((value) =>
      String(value || '')
        .toLowerCase()
        .includes(query)
    );
  });
  const selected = resolvedModel.selectedAccount || null;

  useEffect(() => {
    if (transactionDetail) {
      transactionDetailWasOpen.current = true;
      return;
    }
    if (!transactionDetailWasOpen.current) return;
    transactionDetailWasOpen.current = false;
    transactionDetailTrigger.current?.focus();
  }, [transactionDetail]);

  function openModal(kind, row = null) {
    setModal({ kind, account: row, error: '' });
  }

  function runCommand(action) {
    onAction?.(action);
    if (!workbook) {
      setModal(null);
      if (action?.type === ACCOUNT_ACTIONS.CREATE) onCreateRequestHandled?.();
      return;
    }
    const executor =
      typeof commandExecutor === 'function' ? commandExecutor : executeAccountCommand;
    const result = executor(workbook, action, services);
    if (result?.ok) {
      const createdEvent = asArray(result.events).find((event) => event.type === 'account.created');
      if (createdEvent?.accountId) setSelectedAccountId(createdEvent.accountId);
      setModal(null);
      if (action?.type === ACCOUNT_ACTIONS.CREATE) onCreateRequestHandled?.();
    } else {
      setModal((current) => ({
        ...(current || { kind: 'create', account: null }),
        error: result?.errors?.[0]?.message || 'The account change could not be completed.'
      }));
    }
    onCommandResult?.(result);
  }

  const toggleBinding = actions.change('toggle-archived-accounts');
  const boundToggle = toggleBinding.onChange;
  const createBinding = withClick(actions.action('open-account-create'), () => openModal('create'));
  const defaultDate = asOfDate || `${Number(workbook?.year) || 1970}-01-01`;
  const modalAccount = activeModal?.account?.id
    ? asArray(workbook?.accounts).find((account) => account.id === activeModal.account.id) ||
      activeModal.account
    : activeModal?.account;

  return (
    <section data-react-route="accounts" data-workspace="">
      <WorkspaceHeader title="Accounts" icon="account_balance_wallet">
        <PrivateValue as="span" className="workspace-period">
          {resolvedModel.asOfLabel}
        </PrivateValue>
        <div className="accounts-register-actions">
          <div aria-label="Account view" className="account-view-toggle" role="group">
            <button
              aria-label="Grid view"
              title="Grid view"
              aria-pressed={accountView === 'grid'}
              className={`btn btn-icon${accountView === 'grid' ? ' active' : ''}`}
              onClick={() => setAccountView('grid')}
              type="button"
            >
              <Icon name="grid_view" />
            </button>
            <button
              aria-label="List view"
              title="List view"
              aria-pressed={accountView === 'list'}
              className={`btn btn-icon${accountView === 'list' ? ' active' : ''}`}
              onClick={() => setAccountView('list')}
              type="button"
            >
              <Icon name="view_list" />
            </button>
          </div>
        </div>
      </WorkspaceHeader>
      <section className="workspace-figures accounts-summary-grid" aria-label="Account balances">
        <WorkspaceFigure
          binding={actions.action('open-dashboard-account-group', { accountGroup: 'net-worth' })}
          icon="account_balance"
          label="Net Worth"
          tone={resolvedModel.summary?.netWorthTone}
          value={resolvedModel.summary?.netWorthCopy}
        />
        <WorkspaceFigure
          binding={actions.action('open-dashboard-account-group', { accountGroup: 'asset' })}
          icon="payments"
          label="Assets"
          tone={resolvedModel.summary?.assetTone || 'neutral'}
          value={resolvedModel.summary?.assetCopy}
        />
        <WorkspaceFigure
          binding={actions.action('open-dashboard-account-group', { accountGroup: 'liability' })}
          icon="credit_card"
          label="Credit Card Outstanding"
          tone={resolvedModel.summary?.creditTone || 'neutral'}
          value={resolvedModel.summary?.creditCopy}
        />
        <WorkspaceFigure
          icon="group"
          label="Accounts"
          value={String(allRows.filter((row) => !row.isArchived).length)}
        />
      </section>
      <section className="accounts-layout-grid">
        <article className="reference-card reference-card-wide">
          <div className="accounts-register-toolbar">
            <div className="accounts-register-heading">
              <h3>All Accounts</h3>
              <PrivateValue as="small" role="status">
                {rows.length} account{rows.length === 1 ? '' : 's'}
              </PrivateValue>
            </div>
            <div className="accounts-register-filters">
              <CavalrySelect
                aria-label="Filter account type"
                onChange={(event) => setAccountTypeFilter(event.target.value)}
                options={ACCOUNT_TYPE_FILTERS}
                value={accountTypeFilter}
              />
              <SearchField
                className="accounts-search"
                label="Search accounts"
                clearLabel="Clear account search"
                onChange={(event) => setAccountSearch(event.target.value)}
                onClear={() => setAccountSearch('')}
                placeholder="Search accounts…"
                type="text"
                value={accountSearch}
              />
              <label className="toggle-inline active-only-toggle">
                <input
                  checked={!showArchived}
                  type="checkbox"
                  {...toggleBinding}
                  onChange={(event) => {
                    boundToggle?.(event);
                    setShowArchived(!event.currentTarget.checked);
                  }}
                />{' '}
                Active only
              </label>
            </div>
          </div>
          <AccountCollection
            actions={actions}
            createBinding={createBinding}
            emptyCopy={
              accountFiltersActive || allRows.length
                ? 'No accounts match these filters.'
                : 'No accounts yet.'
            }
            onClearFilters={
              accountFiltersActive
                ? () => {
                    setAccountSearch('');
                    setAccountTypeFilter('all');
                  }
                : undefined
            }
            onSelect={(id, event) => {
              selectionRef.current = event?.currentTarget;
              setSelectedAccountId(id);
              const detail = detailRef.current;
              if (detail && getComputedStyle(detail).getPropertyValue('--stacked').trim() === '1') {
                detail.focus({ preventScroll: true });
                detail.scrollIntoView?.({ block: 'start' });
              }
            }}
            rows={rows}
            view={accountView}
          />
          <PrivateValue as="p" className="accounts-register-footer">
            Showing {rows.length ? `1 to ${rows.length}` : '0'} of {allRows.length} accounts
          </PrivateValue>
        </article>
        <aside
          className="reference-card account-detail-card"
          ref={detailRef}
          tabIndex={-1}
          aria-label="Selected account"
        >
          <button
            className="btn account-return"
            type="button"
            onClick={() => {
              const source = selectionRef.current;
              (source?.isConnected
                ? source
                : detailRef.current?.previousElementSibling?.querySelector('input')
              )?.focus();
            }}
          >
            <Icon name="arrow_upward" /> Back to accounts
          </button>
          <AccountDetail
            actions={actions}
            editBinding={actions.action('open-account-editor', { accountId: selected?.id || '' })}
            historyBinding={actions.action('open-account-transactions', {
              accountId: selected?.id || ''
            })}
            onEdit={() => openModal('edit', selected)}
            onOpenModal={openModal}
            onSelectTransaction={(transaction, trigger) => {
              transactionDetailTrigger.current = trigger;
              setTransactionDetail(transaction);
            }}
            selected={selected}
          />
        </aside>
      </section>
      {activeModal?.kind === 'create' ? (
        <AccountCreateWizard
          defaultCurrency={resolvedModel.currency}
          defaultDate={defaultDate}
          error={activeModal.error}
          onCancel={() => {
            setModal(null);
            onCreateRequestHandled?.();
          }}
          onSubmit={(payload) => runCommand({ type: ACCOUNT_ACTIONS.CREATE, payload })}
        />
      ) : null}
      {activeModal?.kind === 'edit' ? (
        <AccountEditModal
          key={`${activeModal.kind}-${modalAccount?.id || 'new'}`}
          account={modalAccount}
          balanceCopy={
            selected?.id === modalAccount?.id ? selected.balanceCopy : 'Balance unavailable'
          }
          balanceLabel={selected?.id === modalAccount?.id ? selected.balanceLabel : 'Balance'}
          context={selected?.id === modalAccount?.id ? selected.contextKind : ''}
          currencyLocked={selected?.id === modalAccount?.id && selected.hasHistory === true}
          error={activeModal.error}
          onCancel={() => setModal(null)}
          onSubmit={(payload) => runCommand({ type: ACCOUNT_ACTIONS.UPDATE, payload })}
        />
      ) : null}
      {activeModal?.kind === 'statement' && modalAccount && workbook ? (
        <AccountStatementModal
          account={modalAccount}
          defaultDate={asOfDate || services?.today?.() || localDateKey()}
          error={activeModal.error}
          onCancel={() => setModal(null)}
          onSubmit={(payload) => runCommand({ type: ACCOUNT_ACTIONS.CHECK_STATEMENT, payload })}
          workbook={workbook}
        />
      ) : null}
      {activeModal?.kind === 'repair-currency' ? (
        <AccountCurrencyRepairModal
          account={activeModal.account}
          error={activeModal.error}
          onCancel={() => setModal(null)}
          onConfirm={() =>
            runCommand({
              type: ACCOUNT_ACTIONS.REPAIR_CURRENCY,
              payload: {
                accountId: activeModal.account.id,
                targetCurrency: activeModal.account.repairPreview?.targetCurrency,
                expectedFingerprint: activeModal.account.repairPreview?.fingerprint,
                confirmed: true
              }
            })
          }
          preview={activeModal.account.repairPreview}
        />
      ) : null}
      {activeModal && ['archive', 'restore', 'retire', 'delete'].includes(activeModal.kind) ? (
        <AccountConfirmationModal
          account={activeModal.account}
          error={activeModal.error}
          mode={activeModal.kind}
          onCancel={() => setModal(null)}
          onConfirm={() =>
            runCommand({
              type: {
                archive: ACCOUNT_ACTIONS.ARCHIVE,
                restore: ACCOUNT_ACTIONS.RESTORE,
                retire: ACCOUNT_ACTIONS.RETIRE,
                delete: ACCOUNT_ACTIONS.DELETE
              }[activeModal.kind],
              payload: { accountId: activeModal.account.id }
            })
          }
        />
      ) : null}
      <AccountTransactionDetailModal
        onClose={() => setTransactionDetail(null)}
        transaction={transactionDetail}
      />
    </section>
  );
}

export function AccountRoute(props) {
  return (
    <ActionBindingProvider onAction={props.onAction}>
      <AccountRouteController {...props} />
    </ActionBindingProvider>
  );
}
