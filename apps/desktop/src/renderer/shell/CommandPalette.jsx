import React, { useId, useMemo, useRef, useState } from 'react';

import { manageDialogFocus } from '../shared/ModalFocus.jsx';
import { CavalryIcon } from '../shared/CavalryIcon.jsx';

import { NAVIGATION_ROUTES } from '../app/routes.js';
import { CavalryAssistantMark } from '../features/assistant/CavalryAssistantMark.jsx';

function Icon({ name, className = '' }) {
  return <CavalryIcon className={className} name={name} />;
}

function includesQuery(item, query) {
  if (!query) return true;
  const text = `${item.label} ${item.description || ''}`.toLowerCase();
  return query.split(/\s+/).every((term) => text.includes(term));
}

export function CommandPalette({
  activeRouteId,
  onClose,
  onNavigate,
  onAddTransaction,
  onAddAccount,
  onAskAssistant,
  onAskAdvisor,
  onOpenSetupGuide
}) {
  const [query, setQuery] = useState('');
  const searchRef = useRef(null);
  const resultsRef = useRef(null);
  const resultsId = useId();

  function handleKeys(event) {
    if (event.nativeEvent.isComposing || event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose?.();
      return;
    }
    const buttons = Array.from(resultsRef.current.querySelectorAll('button'));
    if (!buttons.length) return;
    const index = buttons.indexOf(event.target);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next =
        event.key === 'ArrowDown' ? index + 1 : index < 0 ? buttons.length - 1 : index - 1;
      (buttons[next] || searchRef.current).focus();
    } else if (event.target === searchRef.current && event.key === 'Enter') {
      event.preventDefault();
      buttons[0].click();
    } else if (
      index >= 0 &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      (event.key === 'Backspace' || (event.key.length === 1 && event.key !== ' '))
    ) {
      event.preventDefault();
      searchRef.current.focus();
      setQuery((current) =>
        event.key === 'Backspace' ? current.slice(0, -1) : current + event.key
      );
      resultsRef.current.scrollTop = 0;
    }
  }

  const quickActions = useMemo(() => {
    const askAssistant = onAskAssistant || onAskAdvisor;
    const askLabel = typeof onAskAssistant === 'function' ? 'Ask Cavalry' : 'Ask Advisor';
    return [
      typeof onAddTransaction === 'function'
        ? {
            id: 'add-transaction',
            icon: 'add_card',
            label: 'Add transaction',
            description: 'Record income, spending, or a transfer',
            run: onAddTransaction
          }
        : null,
      typeof onAddAccount === 'function'
        ? {
            id: 'add-account',
            icon: 'account_balance_wallet',
            label: 'Add account',
            description: 'Create an asset, liability, or tracking account',
            run: onAddAccount
          }
        : null,
      typeof askAssistant === 'function'
        ? {
            id: 'ask-cavalry',
            companionLogo: true,
            label: askLabel,
            description: 'Ask a question or take action in this workbook',
            run: askAssistant
          }
        : null,
      typeof onOpenSetupGuide === 'function'
        ? {
            id: 'setup-guide',
            icon: 'checklist',
            label: 'Open setup guide',
            description: 'Finish setting up your workspace',
            run: onOpenSetupGuide
          }
        : null
    ].filter(Boolean);
  }, [onAddAccount, onAddTransaction, onAskAdvisor, onAskAssistant, onOpenSetupGuide]);

  const normalizedQuery = query.trim().toLowerCase();
  // Page titles outrank incidental matches in descriptions, so typing
  // "Transactions" and pressing Return never navigates to Notes.
  const rank = (item) => {
    const label = item.label.toLowerCase();
    if (label === normalizedQuery) return 0;
    if (label.startsWith(normalizedQuery)) return 1;
    return label.includes(normalizedQuery) ? 2 : 3;
  };
  const matches = (items) =>
    items.filter((item) => includesQuery(item, normalizedQuery)).sort((a, b) => rank(a) - rank(b));
  const groups = [
    { label: 'Quick actions', items: matches(quickActions) },
    { label: 'Pages', items: matches(NAVIGATION_ROUTES) }
  ]
    .filter((group) => group.items.length)
    .sort((a, b) => rank(a.items[0]) - rank(b.items[0]));
  const count = groups.reduce((total, group) => total + group.items.length, 0);
  const run = (item) => {
    onClose?.();
    if (item.run) item.run();
    else onNavigate?.(item.id);
  };

  return (
    <div
      className="command-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose?.()}
    >
      <section
        aria-label="Command menu"
        aria-modal="true"
        className="command-palette"
        ref={manageDialogFocus}
        onKeyDown={handleKeys}
        role="dialog"
      >
        <div className="command-search">
          <Icon name="search" />
          <input
            aria-label="Search commands"
            data-initial-focus=""
            aria-controls={resultsId}
            onChange={(event) => {
              setQuery(event.target.value);
              resultsRef.current.scrollTop = 0;
            }}
            placeholder="Go to a page or run an action…"
            ref={searchRef}
            type="search"
            value={query}
          />
          <button
            className="command-dismiss"
            aria-label="Close command menu"
            onClick={onClose}
            type="button"
          >
            <kbd>esc</kbd>
          </button>
        </div>
        <div className="command-results" ref={resultsRef} id={resultsId}>
          {groups.map((group) => (
            <div className="command-group" key={group.label}>
              <p>{group.label}</p>
              {group.items.map((item) => (
                <button key={item.id} onClick={() => run(item)} type="button">
                  <span className="command-result-icon">
                    {item.companionLogo ? (
                      <CavalryAssistantMark className="cavalry-assistant-inline-mark" />
                    ) : (
                      <Icon name={item.icon} />
                    )}
                  </span>
                  <span>
                    <strong>{item.label}</strong>
                    <small>{item.description}</small>
                  </span>
                  {item.id === activeRouteId ? (
                    <span className="command-current">Current</span>
                  ) : (
                    <Icon name="arrow_forward" />
                  )}
                </button>
              ))}
            </div>
          ))}
          {!count ? (
            <div className="command-empty">
              <Icon name="search_off" />
              <strong>No matching command</strong>
              <span>Try a page name such as “Budget” or an action such as “Add”.</span>
            </div>
          ) : null}
        </div>
        <footer className="command-footer">
          <span role="status">
            {count} {count === 1 ? 'result' : 'results'}
          </span>
          <span>
            <kbd>↑</kbd>
            <kbd>↓</kbd> Navigate
          </span>
          <span>
            <kbd>↵</kbd> Open
          </span>
        </footer>
      </section>
    </div>
  );
}
