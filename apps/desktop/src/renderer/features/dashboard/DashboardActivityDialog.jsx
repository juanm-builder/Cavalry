import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { useActionBindings } from '../../shared/action-binding.jsx';
import { Balance, DashboardDialog, Icon, Money } from './DashboardElements.jsx';
import {
  accountSummary,
  closingBalance,
  dashboardPeriod,
  inPeriod,
  isDebt,
  isOpening,
  monthName,
  percent,
  rangeLabel,
  shortDate,
  sum
} from './dashboard-activity.js';

const kinds = {
  expense_paid: 'Purchase',
  expense_charged: 'Card purchase',
  income_received: 'Income',
  merchant_refund: 'Refund',
  opening_balance: 'Opening balance',
  daily_interest: 'Interest',
  transfer: 'Transfer',
  debt_payment: 'Debt payment',
  time_deposit_redeemed: 'Deposit redemption'
};
function kindLabel(t) {
  return kinds[t.kind] || kinds[t.eventKind] || t.kind.replaceAll('_', ' ');
}
function count(n, label = 'transaction') {
  return (
    n + ' ' + (n === 1 ? label : label.endsWith('y') ? label.slice(0, -1) + 'ies' : label + 's')
  );
}
function Total({ children, note }) {
  return (
    <div className="ledger-sum">
      {children}
      <small>{note}</small>
    </div>
  );
}
function Line({ label, children }) {
  return (
    <div className="float-line">
      <PrivateValue>{label}</PrivateValue>
      <PrivateValue as="strong">{children}</PrivateValue>
    </div>
  );
}

// Keep dialog navigation local. Back restores the originating control and scroll
// offset, without scrolling the dashboard or remounting the application shell.
function ScrollList({ className, restore, children }) {
  const ref = useRef(null);
  useLayoutEffect(() => {
    if (!restore) return;
    const el = ref.current;
    el.scrollTop = restore.top;
    el.querySelectorAll('button')[restore.index]?.focus({ preventScroll: true });
  }, [restore]);
  return (
    <div className={className} ref={ref}>
      {children}
    </div>
  );
}

function Index({ kind, accounts, view, navigate, restore, ...dialog }) {
  const category = kind === 'categories',
    other = kind === 'other';
  const title = category ? 'All categories' : other ? 'Other assets' : 'All accounts';
  const caption = category
    ? rangeLabel(view.start, view.end)
    : 'As of ' + shortDate(view.end) + ', ' + view.end.slice(0, 4);
  function section(label, items) {
    if (!items.length) return null;
    return (
      <React.Fragment key={label}>
        {label && <div className="month-line">{label}</div>}
        {items.map((item) => (
          <button
            type="button"
            className="transaction account-choice"
            key={item.id}
            onClick={(event) =>
              navigate(event, { kind: category ? 'category' : 'account', id: item.id })
            }
          >
            <span className="tx-desc">
              <PrivateValue as="strong">{item.name}</PrivateValue>
              <small>
                {category
                  ? count(item.rows.length) + ' · ' + percent(item.total, view.total)
                  : count(
                      item.rows.filter(
                        (r) => r.transaction.date.slice(0, 4) === view.end.slice(0, 4)
                      ).length,
                      'entry'
                    ) +
                    ' · ' +
                    (isDebt(item) ? 'Liability' : item.currency + ' asset')}
              </small>
            </span>
            {category ? (
              <Money value={-item.total} />
            ) : (
              <Balance account={item} value={item.baseBalance} base />
            )}
            <Icon name="chevron-right" />
          </button>
        ))}
      </React.Fragment>
    );
  }
  const summary = category ? (
    <Total note="Net spending">
      <Money value={-view.total} />
    </Total>
  ) : other ? (
    <Total note={count(accounts.other.length, 'account')}>
      <Money value={accounts.otherTotal} signed={accounts.otherTotal < 0} />
    </Total>
  ) : null;
  return (
    <DashboardDialog {...dialog} variant="index" title={title} caption={caption} summary={summary}>
      <ScrollList className="group-list" restore={restore}>
        {category ? (
          section('', view.categories)
        ) : other ? (
          section('', accounts.other)
        ) : (
          <>
            {section(
              'Assets',
              accounts.accounts.filter((a) => !a.archived && !isDebt(a))
            )}
            {section(
              'Liabilities',
              accounts.accounts.filter((a) => !a.archived && isDebt(a))
            )}
            {section(
              'Archived',
              accounts.accounts.filter((a) => a.archived)
            )}
          </>
        )}
        {!(category ? view.categories : accounts.accounts).length && (
          <p className="no-posts">No {category ? 'spending' : 'accounts'} recorded.</p>
        )}
      </ScrollList>
    </DashboardDialog>
  );
}

function Receipt({ transaction: t, accounts, activity, onClose, onBack }) {
  const { dispatch } = useActionBindings();
  const caption = rangeLabel(t.date, t.date) + ' · ' + kindLabel(t);
  const total = sum(t.spending, (s) => s.amount);
  const direction = Math.sign(t.cashFlow || -total);
  return (
    <DashboardDialog title={t.description} caption={caption} onClose={onClose} onBack={onBack}>
      {t.spending.length > 1 ? (
        t.spending.map((s) => (
          <Line key={s.id} label={s.name}>
            <Money value={-s.amount} />
          </Line>
        ))
      ) : (
        <Line label="Category">{t.category || kindLabel(t)}</Line>
      )}
      {t.currency && t.currency !== activity.currency && (
        <Line label="Original amount">
          <Money currency={t.currency} value={(direction || 1) * t.amount} neutral={!direction} />
        </Line>
      )}
      {t.legs.map(({ accountId, change, balanceAfter }) => {
        const a = accounts.byId.get(accountId),
          debt = isDebt(a);
        const before = Math.round((balanceAfter - change) * 100) / 100;
        const label = isOpening(t)
          ? 'Opening balance'
          : debt
            ? change > 0
              ? 'Debt added'
              : 'Debt reduced'
            : change > 0
              ? 'Money in'
              : 'Money out';
        return (
          <section className="posting" key={accountId}>
            <PrivateValue as="h3">{a.name}</PrivateValue>
            <Line
              label={debt ? (before < 0 ? 'Previous credit' : 'Previous debt') : 'Previous balance'}
            >
              <Balance account={a} value={before} />
            </Line>
            <Line label={label}>
              <Money value={debt ? -change : change} currency={a.currency} />
            </Line>
            <Line
              label={debt ? (balanceAfter < 0 ? 'Credit after' : 'Debt after') : 'Balance after'}
            >
              <Balance account={a} value={balanceAfter} />
            </Line>
          </section>
        );
      })}
      {(t.legs.length !== 1 || !t.cashFlow) && (
        <Line label="Net cash flow">
          <Money value={t.cashFlow} />
        </Line>
      )}
      {isOpening(t) && (
        <p className="minor">
          This balance starts the account history and is excluded from cash flow.
        </p>
      )}
      {t.kind === 'expense_charged' && (
        <p className="minor">
          This purchase increased card debt. Cash moves when the card is paid.
        </p>
      )}
      {t.kind === 'transfer' && !t.cashFlow && (
        <p className="minor">
          This transfer moved money between accounts without changing cash flow.
        </p>
      )}
      {t.kind === 'debt_payment' && (
        <p className="minor">
          This payment reduced cash and debt. The purchase is counted separately.
        </p>
      )}
      <button
        type="button"
        className="export-link"
        onClick={() => {
          onClose();
          dispatch('open-transaction-detail', { transactionId: t.id });
        }}
      >
        View full details
        <Icon name="open" />
      </button>
    </DashboardDialog>
  );
}

function MonthRail({ options, selected, onChange, account, category, daily }) {
  const rail = useRef(null);
  useLayoutEffect(() => {
    const el = rail.current;
    const active = el.querySelector('[aria-pressed="true"]');
    if (!active) return;
    const rect = active.getBoundingClientRect(),
      parent = el.getBoundingClientRect();
    if (rect.top < parent.top + 30 || rect.bottom > parent.bottom)
      el.scrollTop += rect.top - parent.top - el.clientHeight * 0.45;
  }, [selected]);
  return (
    <aside ref={rail} className={'ledger-rail' + (daily ? ' daily' : '')} aria-label="Period">
      <div className="rail-key">
        <span>{daily ? 'Date' : 'Period'}</span>
        <span>
          {account ? (isDebt(account) ? 'Owed' : 'Balance') : category ? 'Spending' : 'Net flow'}
        </span>
      </div>
      {options.map((option) => (
        <button
          type="button"
          className={'rangerow' + (option.key === 'all' ? ' whole' : '')}
          key={option.key}
          aria-label={option.label}
          aria-pressed={selected === option.key}
          onClick={() => onChange(option.key)}
        >
          <strong>{option.tick}</strong>
          {option.empty ? (
            <span className="no-entries">—</span>
          ) : account ? (
            <Balance account={account} value={option.amount} />
          ) : (
            <Money value={option.amount} />
          )}
        </button>
      ))}
    </aside>
  );
}

function BalanceBreakdown({ account, rows, end }) {
  const { opening, date, added, deducted } = accountSummary(account, rows, end);
  const debt = isDebt(account);
  return (
    <div className="recon">
      <div>
        <span>
          {date ? 'Opening · ' + shortDate(date) : debt ? 'Debt at start' : 'Starting balance'}
        </span>
        <Balance account={account} value={opening} />
      </div>
      <div>
        <span>{debt ? 'Debt added' : 'Added'}</span>
        <Money currency={account.currency} value={debt ? -added : added} />
      </div>
      <div>
        <span>{debt ? 'Debt reduced' : 'Deducted'}</span>
        <Money currency={account.currency} value={debt ? -deducted : deducted} />
      </div>
    </div>
  );
}

function FlowDirection({ rows, out, onChange }) {
  return (
    <div className="flow-filters">
      {[false, true].map((d) => {
        const matching = rows.filter((r) => (d ? r.value < 0 : r.value > 0));
        return (
          <button
            type="button"
            key={String(d)}
            className="flow-filter"
            aria-pressed={out === d}
            onClick={() => onChange(d)}
          >
            <span>{count(matching.length, d ? 'outflow' : 'inflow')}</span>
            <Money value={sum(matching, (r) => r.value)} />
          </button>
        );
      })}
    </div>
  );
}
function Transaction({ row, accounts, account, flow, navigate }) {
  const { transaction: t, value, leg } = row;
  const names = t.legs
    .filter((l) => l.accountId !== account?.id)
    .map((l) => accounts.byId.get(l.accountId).name)
    .join(' · ');
  const meta = [
    flow ? t.category || kindLabel(t) : kindLabel(t),
    names || (account ? t.category : '')
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <button
      type="button"
      className="transaction"
      onClick={(event) => navigate(event, { kind: 'receipt', id: t.id })}
    >
      <time dateTime={t.date}>{shortDate(t.date)}</time>
      <span className="tx-desc">
        <PrivateValue as="strong">{t.description}</PrivateValue>
        <PrivateValue as="small">{meta}</PrivateValue>
      </span>
      <span className="tx-values">
        {account && isOpening(t) ? (
          <Balance account={account} value={leg.balanceAfter} />
        ) : (
          <Money value={value} currency={account?.currency} />
        )}
        {account && !isOpening(t) && (
          <small>
            {isDebt(account) ? (leg.balanceAfter < 0 ? 'Credit ' : 'Owed ') : 'Bal. '}
            <Balance account={account} value={leg.balanceAfter} />
          </small>
        )}
      </span>
      <Icon name="chevron-right" />
    </button>
  );
}

function Transactions({ rows, grouped, newest, empty, restore, ...props }) {
  const groups = new Map();
  for (const row of rows) {
    const key = grouped ? row.transaction.date.slice(0, 7) : 'all';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const { account } = props;
  const ordered = [...groups];
  if (!newest) ordered.reverse();
  return (
    <ScrollList className="tx-list" restore={restore}>
      {!rows.length && (
        <div className="no-posts">
          <Icon name="calendar-days" />
          <strong>{empty}</strong>
        </div>
      )}
      {ordered.map(([key, bucket]) => (
        <React.Fragment key={key}>
          {grouped && (
            <div className="month-line">
              <span>
                {monthName(key)} <i>· {bucket.length}</i>
              </span>
              {account ? (
                <span className="close-amt">
                  Closing <Balance account={account} value={bucket[0].leg.balanceAfter} />
                </span>
              ) : (
                <Money value={sum(bucket, (r) => r.value)} />
              )}
            </div>
          )}
          {(newest ? bucket : bucket.reverse()).map((row) => (
            <Transaction key={row.transaction.id} row={row} {...props} />
          ))}
        </React.Fragment>
      ))}
    </ScrollList>
  );
}

function Ledger({ page, update, view, activity, accounts, navigate, restore, ...dialog }) {
  const { kind, id, out = false, newest = true } = page;
  const account = kind === 'account' ? accounts.byId.get(id) : null;
  const category = kind === 'category' ? view.categories.find((c) => c.id === id) : null;
  const flow = kind === 'flow';
  const period = useMemo(
    () => (account && view.period !== 'yearly' ? dashboardPeriod(activity, 'yearly') : view),
    [account, view, activity]
  );
  const annual = period.period === 'yearly';
  const hasRail = annual || flow;
  const source = account
    ? account.rows
    : category
      ? category.rows
      : period.transactions
          .filter((t) => t.cashFlow)
          .map((transaction) => ({ transaction, value: transaction.cashFlow }));
  const ranges = [
    {
      key: 'all',
      label: period.title,
      tick: annual ? 'YTD' : period.period === 'monthly' ? 'Month' : 'Week',
      start: period.start,
      end: period.end
    }
  ];
  if (account && view.period === 'weekly')
    ranges.push({ key: 'week', label: view.title, tick: 'Week', start: view.start, end: view.end });
  if (hasRail) ranges.push(...period.points);
  const initial =
    account && view.period !== 'yearly'
      ? view.period === 'weekly'
        ? 'week'
        : view.end.slice(0, 7)
      : 'all';
  const options = ranges.map((range) => {
    const rows = source.filter((r) => inPeriod(r, range));
    const amount = account ? closingBalance(account, range.end) : sum(rows, (r) => r.value);
    return { ...range, rows, amount, empty: !rows.length && !amount };
  });
  const selected = options.find((o) => o.key === (page.key ?? initial)) || options[0];
  const { rows, amount, key, end, start } = selected;
  const shown = flow ? rows.filter((r) => (out ? r.value < 0 : r.value > 0)) : rows;
  const when = rangeLabel(start, end);
  const title = account?.name ?? category?.name ?? selected.label;
  const caption = account
    ? (isDebt(account) ? 'Liability' : 'Account') + ' · ' + when
    : category
      ? 'Spending · ' + when
      : (annual ? 'Monthly' : 'Daily') + ' details · Cash flow';
  const closing =
    account &&
    (isDebt(account) ? (amount < 0 ? 'Card credit' : 'Closing debt') : 'Closing balance');
  const pool = category
    ? sum(
        period.transactions.filter((t) => t.date >= start && t.date <= end),
        (t) => sum(t.spending, (s) => s.amount)
      )
    : 0;
  const note = account ? (
    <>
      {closing}
      {account.currency !== activity.currency && end === activity.asOfDate && (
        <>
          {' '}
          · <Balance account={account} value={account.baseBalance} base />
        </>
      )}
    </>
  ) : category ? (
    pool > 0 && amount <= 0 ? (
      percent(-amount, pool) + ' of spending'
    ) : amount > 0 ? (
      'Net refund'
    ) : (
      'Net spending'
    )
  ) : key === 'all' ? (
    'Net cash flow'
  ) : (
    <>
      Running total <Money value={selected.running} />
    </>
  );
  const summary = (
    <Total note={note}>
      {account ? <Balance account={account} value={amount} /> : <Money value={amount} />}
    </Total>
  );
  let footer = '';
  if (account?.hasCurrencyMismatch)
    footer = 'Currency repair required. Balances use historical base amounts.';
  else if (account && isDebt(account))
    footer = 'Red adds to the amount owed. Green shows payments or refunds that reduce it.';
  else if (account && account.currency !== activity.currency)
    footer =
      'Activity in ' +
      account.currency +
      '. The converted balance uses the workbook exchange rate.';
  else if (account && rows.some((r) => r.transaction.kind === 'transfer'))
    footer = 'Transfers between your assets affect this balance and leave net worth unchanged.';
  else if (flow && key !== 'all' && annual && end === view.end)
    footer = 'Through ' + shortDate(end) + ', ' + end.slice(0, 4) + '.';
  const empty =
    selected.count === 0
      ? 'No records for ' + selected.label + '.'
      : flow
        ? 'No ' + (out ? 'outflows' : 'inflows') + ' recorded for this period.'
        : account
          ? 'No entries for this account in this period.'
          : 'No spending or refunds in this period.';
  function move(event) {
    const rail = event.target.closest('.ledger-rail');
    const keys = rail
      ? ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']
      : ['ArrowLeft', 'ArrowRight'];
    if (!hasRail || !keys.includes(event.key)) return;
    event.preventDefault();
    const next =
      options.indexOf(selected) + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1);
    if (!options[next]) return;
    update({ key: options[next].key });
    rail?.querySelectorAll('button')[next].focus({ preventScroll: true });
  }
  return (
    <DashboardDialog
      {...dialog}
      title={title}
      caption={caption}
      summary={summary}
      variant="ledger"
      onKeyDown={move}
    >
      <div className={hasRail ? 'ledger-grid' : 'ledger-grid single'}>
        {hasRail && (
          <MonthRail
            selected={key}
            account={account}
            category={category}
            daily={!annual}
            options={options}
            onChange={(key) => update({ key })}
          />
        )}
        <section className="ledger-right">
          {account && <BalanceBreakdown account={account} rows={rows} end={end} />}
          {flow && <FlowDirection rows={rows} out={out} onChange={(out) => update({ out })} />}
          <div className="tx-toolbar">
            <strong aria-live="polite">
              {count(shown.length, account ? 'entry' : 'transaction')}
            </strong>
            {shown.length > 1 && (
              <button
                type="button"
                className="sort-order"
                onClick={() => update({ newest: !newest })}
              >
                {newest ? 'Newest' : 'Oldest'} first
                <Icon name={newest ? 'chevron-down' : 'chevron-up'} />
              </button>
            )}
          </div>
          <Transactions
            key={key + ':' + out + ':' + newest}
            rows={shown}
            grouped={annual && key === 'all'}
            newest={newest}
            empty={empty}
            accounts={accounts}
            account={account}
            flow={flow}
            navigate={navigate}
            restore={restore}
          />
          {footer && <div className="tx-note">{footer}</div>}
        </section>
      </div>
    </DashboardDialog>
  );
}

export function DashboardActivityDialog({ initial, activity, view, accounts, onClose }) {
  const [page, setPage] = useState(() => ({ ...initial, newest: !initial.key }));
  const { kind, previous } = page;
  function navigate(event, next) {
    const button = event.currentTarget;
    const list = button.closest('.tx-list,.group-list');
    const restore = {
      top: list.scrollTop,
      index: Array.from(list.querySelectorAll('button')).indexOf(button)
    };
    setPage({ ...next, previous: { ...page, restore } });
  }
  const dialog = { onClose, onBack: previous ? () => setPage(previous) : null };
  const props = { ...dialog, view, accounts, navigate, restore: page.restore };
  if (kind === 'explain')
    return (
      <DashboardDialog
        {...dialog}
        title="Spending and cash flow"
        caption={rangeLabel(view.start, view.end)}
      >
        <Line label={'All ' + count(view.categories.length, 'category')}>
          <Money value={-view.total} />
        </Line>
        <Line label="Money out">
          <Money value={-view.outflow} />
        </Line>
        <p className="cv-explain">
          Category shares use purchases less refunds across all categories in this period. A card
          purchase increases spending when charged and affects cash when you pay the bill.
        </p>
      </DashboardDialog>
    );
  if (['accounts', 'categories', 'other'].includes(kind)) return <Index {...props} kind={kind} />;
  if (kind === 'receipt') {
    const t = activity.transactions.find((t) => t.id === page.id);
    if (t) return <Receipt {...dialog} transaction={t} accounts={accounts} activity={activity} />;
  }
  if (
    kind === 'receipt' ||
    (kind === 'category' && !view.categories.some((c) => c.id === page.id)) ||
    (kind === 'account' && !accounts.byId.has(page.id))
  ) {
    return (
      <DashboardDialog {...dialog} title="Activity changed" caption="Dashboard">
        <p className="minor">This item is no longer in the selected period.</p>
      </DashboardDialog>
    );
  }
  return (
    <Ledger
      {...props}
      page={page}
      activity={activity}
      update={(patch) => setPage({ ...page, ...patch, restore: null })}
    />
  );
}
