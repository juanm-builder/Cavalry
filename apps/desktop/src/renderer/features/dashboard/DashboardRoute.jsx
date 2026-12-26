import React, { useMemo, useState } from 'react';
import { ActionBindingProvider, useActionBindings } from '../../shared/action-binding.jsx';
import { useAmountVisibility } from '../../app/AmountVisibilityProvider.jsx';
import { PrivateValue } from '../../shared/PrivateValue.jsx';
import { DashboardCashFlow } from './DashboardCashFlow.jsx';
import { DashboardCustomizer, dashboardPreferences } from './DashboardCustomizer.jsx';
import { Balance, Icon, Money, MoneyFormat, dashboardCurrency } from './DashboardElements.jsx';
import { DashboardActivityDialog } from './DashboardActivityDialog.jsx';
import {
  dashboardAccounts,
  dashboardPeriod,
  isDebt,
  percent,
  rangeLabel,
  shortDate
} from './dashboard-activity.js';
import './dashboard-home.css';
import './dashboard-dialog.css';

function Controls({ view, changePeriod }) {
  const actions = useActionBindings();
  return (
    <div className="bar">
      <h1>
        <Icon name="calendar-days" />
        {view.title}
      </h1>
      <div className="flex">
        <div className="switch" role="group" aria-label="Activity period">
          {Object.entries({ weekly: 'Week', monthly: 'Month', yearly: 'Year' }).map(
            ([key, name]) => (
              <button
                type="button"
                key={key}
                aria-pressed={view.period === key}
                onClick={() => changePeriod(key)}
              >
                {name}
              </button>
            )
          )}
        </div>
        <button
          type="button"
          className="layout"
          aria-label="Customize dashboard"
          aria-haspopup="dialog"
          {...actions.action('open-dashboard-customizer')}
        >
          <Icon name="sliders-horizontal" />
          <span>Customize</span>
        </button>
      </div>
    </div>
  );
}

function Metric({ title, value, onClick }) {
  const line = (
    <>
      <span>{title}</span>
      <i />
      <Money value={value} signed={!!onClick} />
    </>
  );
  return onClick ? (
    <button type="button" className="lead cash-link" aria-haspopup="dialog" onClick={onClick}>
      {line}
      <Icon name="chevron-right" />
    </button>
  ) : (
    <div className="lead">{line}</div>
  );
}

function Summary({ title, when, value, children }) {
  return (
    <div className="summary" data-dashboard-module="command">
      <div className="split">
        <h2>{title}</h2>
        <span className="tag">{when}</span>
      </div>
      <div className="big">
        <Money value={value} />
      </div>
      {children}
    </div>
  );
}

function Spending({ view, open }) {
  return (
    <section className="categories" data-dashboard-module="spending">
      <div className="sectionhead split">
        <div className="flex">
          <h3>Spending by category</h3>
          <button
            className="icon-info"
            type="button"
            aria-haspopup="dialog"
            aria-label="How spending differs from cash flow"
            onClick={() => open({ kind: 'explain' })}
          >
            <Icon name="info" />
          </button>
        </div>
        <button
          className="action"
          type="button"
          aria-label={'All ' + view.categories.length + ' spending categories'}
          aria-haspopup="dialog"
          onClick={() => open({ kind: 'categories' })}
        >
          All {view.categories.length}
          <Icon name="open" />
        </button>
      </div>
      <div className="list">
        {view.categories.slice(0, 6).map((c) => (
          <button
            className="rowline category"
            key={c.id}
            type="button"
            aria-haspopup="dialog"
            onClick={() => open({ kind: 'category', id: c.id })}
          >
            <PrivateValue>{c.name}</PrivateValue>
            <span className="strip" aria-hidden="true">
              <i
                style={{
                  width:
                    (view.total > 0 ? Math.min(100, (Math.abs(c.total) / view.total) * 100) : 0) +
                    '%'
                }}
              />
            </span>
            <span className="pct">{percent(c.total, view.total)}</span>
            <Money value={-c.total} />
            <Icon name="chevron-right" />
          </button>
        ))}
        {!view.categories.length && <p className="empty">No spending recorded in this period.</p>}
      </div>
    </section>
  );
}

function accountIcon(a, currency) {
  if (isDebt(a)) return 'credit-card';
  if (a.currency !== currency) return 'banknote';
  return (
    { investment: 'chart-no-axes-combined', savings: 'piggy-bank', cash: 'banknote' }[a.type] ||
    'landmark'
  );
}

function Accounts({ accounts, open, currency }) {
  function row(a) {
    const subtype = (a.type || a.group).replaceAll('_', ' ');
    const label = a.hasCurrencyMismatch
      ? 'Currency repair required'
      : a.currency !== currency
        ? a.currency + ' in ' + currency
        : subtype.charAt(0).toUpperCase() + subtype.slice(1);
    return (
      <button
        key={a.id}
        type="button"
        className={'rowline acct' + (isDebt(a) ? ' owed' : '')}
        aria-haspopup="dialog"
        onClick={() => open({ kind: 'account', id: a.id })}
      >
        <span className="symbol">
          <Icon name={accountIcon(a, currency)} />
        </span>
        <PrivateValue className="nm">
          {a.name}
          <span className="subnm">
            {label}
            {isDebt(a) && a.type ? ' · Liability' : ''}
            {a.archived ? ' · Archived' : ''}
          </span>
        </PrivateValue>
        <Balance account={a} value={a.baseBalance} base />
        <Icon name="chevron-right" />
      </button>
    );
  }
  return (
    <section data-dashboard-module="money_shape">
      <div className="sectionhead split">
        <h3>Account balances</h3>
        <button
          type="button"
          className="action"
          aria-haspopup="dialog"
          onClick={() => open({ kind: 'accounts' })}
        >
          All accounts
          <Icon name="open" />
        </button>
      </div>
      <div className="list">
        {accounts.assets.map(row)}
        {!!accounts.other.length && (
          <button
            className="rowline acct"
            type="button"
            aria-haspopup="dialog"
            onClick={() => open({ kind: 'other' })}
          >
            <span className="symbol">
              <Icon name="layers" />
            </span>
            <span className="nm">
              Other assets
              <span className="subnm">
                {accounts.other.length} {accounts.other.length === 1 ? 'account' : 'accounts'}
              </span>
            </span>
            <Money value={accounts.otherTotal} signed={accounts.otherTotal < 0} />
            <Icon name="chevron-right" />
          </button>
        )}
        {accounts.debts.map(row)}
        {!accounts.assets.length && !accounts.debts.length && (
          <p className="empty">No outstanding balances.</p>
        )}
      </div>
    </section>
  );
}

function Home({ activity, layout }) {
  const [period, setPeriod] = useState('yearly');
  const [panel, open] = useState(null);
  const { amountsHidden } = useAmountVisibility();
  const view = useMemo(() => dashboardPeriod(activity, period), [activity, period]);
  const accounts = useMemo(() => dashboardAccounts(activity), [activity]);
  const prefs = dashboardPreferences(layout);
  const { currency, asOfDate, netWorth, totalAssets, totalLiabilities } = activity;
  const formatMoney = (value) => dashboardCurrency(value, currency, prefs.centavos);
  const showMain = prefs.command || prefs.flows || prefs.spending;
  const showBasis = prefs.command || prefs.money_shape;
  return (
    <MoneyFormat.Provider value={{ currency, centavos: prefs.centavos }}>
      <Controls view={view} changePeriod={setPeriod} />
      {activity.unresolvedCount > 0 && (
        <p className="warning" role="status">
          {activity.unresolvedCount} entries need currency review. Cash flow and spending exclude
          unresolved entries.
        </p>
      )}
      <div className="sheet">
        {showMain && (
          <div className="page activity">
            {prefs.command && (
              <Summary
                title="Net cash flow"
                when={rangeLabel(view.start, view.end, false)}
                value={view.net}
              >
                <Metric
                  title="Money in"
                  value={view.inflow}
                  onClick={() => open({ kind: 'flow', out: false })}
                />
                <Metric
                  title="Money out"
                  value={-view.outflow}
                  onClick={() => open({ kind: 'flow', out: true })}
                />
              </Summary>
            )}
            {prefs.flows && (
              <DashboardCashFlow
                key={period}
                points={view.points}
                period={period}
                formatMoney={formatMoney}
                hidden={amountsHidden}
                onDetails={(i) =>
                  open({
                    kind: 'flow',
                    key: view.points[i].key,
                    out: !view.points[i].inflow && !!view.points[i].outflow
                  })
                }
              />
            )}
            {prefs.spending && <Spending view={view} open={open} />}
          </div>
        )}
        {showBasis && (
          <div className="page basis">
            {prefs.command && (
              <Summary title="Net worth" when={'As of ' + shortDate(asOfDate)} value={netWorth}>
                <Metric title="Assets" value={totalAssets} />
                <Metric title="Liabilities" value={-totalLiabilities} />
              </Summary>
            )}
            {prefs.money_shape && <Accounts accounts={accounts} open={open} currency={currency} />}
          </div>
        )}
        {!showMain && !showBasis && (
          <p className="empty">No dashboard sections are visible. Choose Customize to show them.</p>
        )}
      </div>
      {panel && (
        <DashboardActivityDialog
          initial={panel}
          accounts={accounts}
          view={view}
          activity={activity}
          onClose={() => open(null)}
        />
      )}
    </MoneyFormat.Provider>
  );
}

export function DashboardRoute({ model, onAction, customizer }) {
  return (
    <ActionBindingProvider onAction={onAction}>
      <section className="dashboard-home" data-react-route="dashboard" aria-label="Dashboard">
        {model?.activity ? (
          <Home activity={model.activity} layout={model.layout} />
        ) : (
          <p role="status">Loading Dashboard…</p>
        )}
      </section>
      {customizer && <DashboardCustomizer layout={customizer.layout} />}
    </ActionBindingProvider>
  );
}
