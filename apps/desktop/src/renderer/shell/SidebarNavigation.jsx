import React from 'react';

import { NAVIGATION_ROUTES } from '../app/routes.js';
import cavalryMark from '../assets/cavalry-mark.png';
import { CavalryIcon } from '../shared/CavalryIcon.jsx';
import {
  isSidebarUpdateVisible,
  SidebarUpdateProgress,
  SidebarUpdateStatus
} from './SidebarUpdateStatus.jsx';

const NAVIGATION_GROUPS = Object.freeze([
  Object.freeze({ id: 'home', label: 'Workspace', routes: ['dashboard', 'notes'] }),
  Object.freeze({
    id: 'money',
    label: 'Money',
    routes: ['ledger', 'budgets', 'accounts', 'bills']
  }),
  Object.freeze({ id: 'manage', label: 'Manage', routes: ['categories', 'settings'] })
]);

function CavalryMark() {
  return (
    <span
      aria-label="Cavalry"
      className="brand-symbol"
      role="img"
      style={{ '--brand-symbol-source': `url(${cavalryMark})` }}
      title="Cavalry"
    />
  );
}

function normalizeCount(value) {
  const count = Number(value);
  return Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
}

function moveNavigationFocus(event) {
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const items = Array.from(event.currentTarget.querySelectorAll('button'));
  const index = items.indexOf(event.target);
  if (index < 0) return;
  const destinations = {
    ArrowDown: (index + 1) % items.length,
    ArrowUp: (index + items.length - 1) % items.length,
    Home: 0,
    End: items.length - 1
  };
  const next = items[destinations[event.key]];
  if (!next) return;
  event.preventDefault();
  next.focus();
}

function NavigationButton({ route, activeRouteId, pendingDraftCount, onNavigate }) {
  const isActive = route.id === activeRouteId;
  const badgeCount = route.id === 'ai-drafts' ? normalizeCount(pendingDraftCount) : 0;
  const accessibleLabel = badgeCount ? `${route.label}, ${badgeCount} pending` : route.label;

  return (
    <button
      aria-current={isActive ? 'page' : undefined}
      aria-label={accessibleLabel}
      className={`nav-item${isActive ? ' active' : ''}`}
      onClick={() => onNavigate?.(route.id)}
      title={route.label}
      type="button"
    >
      <span className="nav-copy">
        <CavalryIcon name={route.icon} />
        <span>
          <b>{route.label}</b>
          <small>{route.description}</small>
        </span>
      </span>
      {badgeCount ? <span className="nav-count">{badgeCount}</span> : null}
    </button>
  );
}

export function SidebarNavigation({
  activeRouteId,
  compact = false,
  workbookName = 'Finance workspace',
  pendingDraftCount = 0,
  userInitials = 'CA',
  userLabel = 'Cavalry User',
  update,
  onNavigate,
  onAddTransaction,
  onAddAccount
}) {
  const hasQuickActions =
    typeof onAddTransaction === 'function' || typeof onAddAccount === 'function';
  const updateVisible = isSidebarUpdateVisible(update?.state);
  const updateStatus = ['available', 'downloading', 'ready', 'error'].includes(
    update?.state?.status
  )
    ? update.state.status
    : '';

  return (
    <aside aria-label="Application sidebar" className="nav-rail">
      <div className="brand-block">
        <CavalryMark />
        <div className="brand-copy">
          <strong>Cavalry</strong>
          <small title={workbookName}>{workbookName || 'Finance workspace'}</small>
        </div>
      </div>

      <nav
        aria-label="Workbook"
        className="rail-section nav-groups"
        id="workbook-navigation"
        onKeyDown={moveNavigationFocus}
      >
        {NAVIGATION_GROUPS.map((group) => (
          <section className="nav-group" key={group.id}>
            <p className="nav-group-label">{group.label}</p>
            <div className="nav-list nav-list-expanded">
              {group.routes.map((routeId) => {
                const route = NAVIGATION_ROUTES.find((item) => item.id === routeId);
                return route ? (
                  <NavigationButton
                    key={route.id}
                    activeRouteId={activeRouteId}
                    onNavigate={onNavigate}
                    pendingDraftCount={pendingDraftCount}
                    route={route}
                  />
                ) : null;
              })}
            </div>
          </section>
        ))}
      </nav>

      {hasQuickActions ? (
        <section aria-label="Quick add" className="quick-add-card">
          {!compact ? (
            <div className="quick-add-title">
              <strong>Quick Add</strong>
            </div>
          ) : null}
          {typeof onAddTransaction === 'function' ? (
            <button
              aria-label="Add Transaction"
              className="quick-add-primary"
              onClick={onAddTransaction}
              title="Add Transaction"
              type="button"
            >
              <CavalryIcon name="receipt_long" />
              Add Transaction
            </button>
          ) : null}
          {typeof onAddAccount === 'function' ? (
            <button
              aria-label="Add Account"
              className="quick-add-primary"
              onClick={onAddAccount}
              title="Add Account"
              type="button"
            >
              <CavalryIcon name="account_balance_wallet" />
              Add Account
            </button>
          ) : null}
        </section>
      ) : null}

      <SidebarUpdateProgress update={update} />

      {!compact || updateVisible ? (
        <div
          className={`rail-user-card${updateVisible ? ` has-update update-${updateStatus}` : ''}`}
        >
          <span aria-hidden="true">{userInitials}</span>
          <strong>{userLabel}</strong>
          <SidebarUpdateStatus update={update} />
        </div>
      ) : null}
    </aside>
  );
}
