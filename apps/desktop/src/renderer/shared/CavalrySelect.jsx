import { PrivateValue } from './PrivateValue.jsx';
import React, { useLayoutEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { CavalryIcon } from './CavalryIcon.jsx';
import { selectMenuPosition } from './select-menu-position.js';

/*
 * Cavalry's dropdown.
 *
 * Native <select> menus are drawn by the OS: they ignore the skin, and in
 * WKWebView they also ignore padding on the closed control, which slid field
 * text underneath any leading icon. This renders the trigger and the menu
 * ourselves so every dropdown reads like the category picker — leading icon,
 * optional group headings, a right-aligned detail column, and a check on the
 * current choice.
 *
 * It reuses the `categorized-select-*` class names on purpose: those rules are
 * already the app's dropdown design, so sharing them keeps one visual source
 * of truth. `cavalry-select` marks the generic variant for the few additions
 * it needs.
 */

function asString(value) {
  return String(value == null ? '' : value).trim();
}

function normalizeOptions(options) {
  return (Array.isArray(options) ? options : [])
    .map((option) => {
      if (option == null) return null;
      const value = asString(option.value ?? option.id);
      const label = asString(option.label ?? option.name) || value;
      if (!label) return null;
      return {
        ...option,
        value,
        label,
        icon: asString(option.icon),
        meta: asString(option.meta),
        group: asString(option.group),
        disabled: option.disabled === true
      };
    })
    .filter(Boolean);
}

function groupOptions(options) {
  // Groups keep the order they first appear in, so callers control sequencing
  // by ordering their options rather than matching a fixed taxonomy.
  const order = [];
  const byGroup = new Map();
  for (const option of options) {
    if (!byGroup.has(option.group)) {
      byGroup.set(option.group, []);
      order.push(option.group);
    }
    byGroup.get(option.group).push(option);
  }
  return order.map((group) => ({ group, options: byGroup.get(group) }));
}

export function CavalrySelect({
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledBy,
  className = '',
  clearLabel = '',
  compact = false,
  createLabel = '',
  onCreate,
  disabled = false,
  id,
  leadingIcon = '',
  name,
  onChange,
  options = [],
  placeholder = 'Choose an option',
  showLeadingIcon = true,
  value = '',
  ...rest
}) {
  const generatedId = useId();
  const controlId = id || `cavalry-select-${generatedId.replace(/:/g, '')}`;
  const listboxId = `${controlId}-listbox`;
  const rootRef = useRef(null);
  const menuRef = useRef(null);
  const triggerRef = useRef(null);
  const typeaheadRef = useRef({ query: '', at: 0 });
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const grouped = useMemo(() => {
    const groups = groupOptions(normalizeOptions(options));
    if (clearLabel) {
      groups.unshift({
        action: 'clear',
        options: [{ label: clearLabel, value: '', icon: 'select_all' }]
      });
    }
    if (createLabel && onCreate) {
      groups.push({
        action: 'create',
        options: [{ label: createLabel, icon: 'add_circle' }]
      });
    }
    return groups;
  }, [options, clearLabel, createLabel, onCreate]);
  // The keyboard follows the rendered order even when callers interleave groups.
  const normalized = grouped.flatMap((entry) => entry.options);
  const optionIndexes = new Map(normalized.map((option, index) => [option, index]));
  const selectedValue = asString(value);
  const selected =
    clearLabel && !selectedValue
      ? null
      : normalized.find((option) => option.value === selectedValue);
  const selectableIndexes = normalized
    .map((option, index) => (option.disabled ? -1 : index))
    .filter((index) => index >= 0);
  const hasIcons = showLeadingIcon && (leadingIcon || normalized.some((option) => option.icon));
  const activeId = open && normalized[activeIndex] ? `${listboxId}-${activeIndex}` : undefined;

  useLayoutEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const positionMenu = (event) => {
      if (event?.type === 'scroll' && menu.contains(event.target)) return;
      const rect = rootRef.current.getBoundingClientRect();
      Object.assign(menu.style, selectMenuPosition(rect, compact ? 106 : undefined));
    };
    positionMenu();
    const closeOutside = (event) => {
      if (!rootRef.current?.contains(event.target) && !menu.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    window.addEventListener('resize', positionMenu);
    window.addEventListener('scroll', positionMenu, true);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      window.removeEventListener('resize', positionMenu);
      window.removeEventListener('scroll', positionMenu, true);
    };
  }, [open, compact]);

  useLayoutEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView?.({ block: 'nearest' });
  }, [activeId]);

  // Opening highlights the current choice so arrow keys continue from there.
  function openMenu() {
    typeaheadRef.current = { query: '', at: 0 };
    triggerRef.current?.focus({ preventScroll: true });
    const current = normalized.findIndex(
      (option) => !option.disabled && option.value === selectedValue
    );
    setActiveIndex(current >= 0 ? current : (selectableIndexes[0] ?? -1));
    setOpen(true);
  }

  function commit(nextValue) {
    setOpen(false);
    triggerRef.current?.focus({ preventScroll: true });
    if (nextValue === undefined) {
      onCreate?.();
      return;
    }
    if (nextValue === selectedValue) return;
    // Shaped like a change event so existing `actions.change(...)` bindings,
    // which read currentTarget.value, keep working unchanged.
    onChange?.({
      target: { value: nextValue, name: name || '' },
      currentTarget: { value: nextValue, name: name || '' }
    });
  }

  function moveActive(offset) {
    if (!selectableIndexes.length) return;
    const position = selectableIndexes.indexOf(activeIndex);
    const nextPosition =
      position < 0
        ? offset > 0
          ? 0
          : selectableIndexes.length - 1
        : (position + offset + selectableIndexes.length) % selectableIndexes.length;
    setActiveIndex(selectableIndexes[nextPosition]);
  }

  // `timeStamp` comes off the keyboard event so the component stays pure.
  function typeahead(character, timeStamp) {
    const state = typeaheadRef.current;
    state.query = timeStamp - state.at > 800 ? character : state.query + character;
    state.at = timeStamp;
    const query = state.query.toLowerCase();
    const match = normalized.findIndex(
      (option) => !option.disabled && option.label.toLowerCase().startsWith(query)
    );
    if (match >= 0) setActiveIndex(match);
  }

  function onTriggerKeyDown(event) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Tab') {
      if (open) setOpen(false);
      return;
    }
    if (event.key === 'Escape') {
      if (!open) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      moveActive(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      if (!open) return;
      event.preventDefault();
      setActiveIndex(
        event.key === 'Home'
          ? selectableIndexes[0]
          : selectableIndexes[selectableIndexes.length - 1]
      );
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (!open) {
        openMenu();
        return;
      }
      const option = normalized[activeIndex];
      if (option && !option.disabled) commit(option.value);
      return;
    }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (!open) openMenu();
      typeahead(event.key, event.timeStamp);
    }
  }

  const menu = open
    ? createPortal(
        <PrivateValue
          as="div"
          aria-label={ariaLabel ? `${ariaLabel} options` : undefined}
          className={`categorized-select-menu cavalry-select-menu${hasIcons ? '' : ' is-plain'}${compact ? ' is-compact' : ''}`}
          id={listboxId}
          ref={menuRef}
          role="listbox"
          aria-labelledby={ariaLabel ? undefined : ariaLabelledBy || controlId}
          onMouseDown={(event) => {
            if (event.target.closest('[role="option"]')) event.preventDefault();
          }}
        >
          {normalized.length ? (
            grouped.map((entry) => (
              <PrivateValue
                as="section"
                aria-label={entry.group || undefined}
                className="categorized-select-group"
                key={entry.action || `group-${entry.group}`}
                role={entry.group ? 'group' : undefined}
              >
                {entry.group ? (
                  <PrivateValue as="div" className="categorized-select-group-label">
                    {entry.group}
                  </PrivateValue>
                ) : null}
                {entry.options.map((option) => {
                  const index = optionIndexes.get(option);
                  const isSelected = option.value === selectedValue;
                  const optionClass = [
                    entry.action === 'clear' && 'categorized-select-clear',
                    entry.action === 'create' && 'categorized-select-create-option',
                    isSelected && 'selected',
                    index === activeIndex && 'is-active'
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <PrivateValue
                      as="button"
                      aria-label={option.meta ? `${option.label} — ${option.meta}` : option.label}
                      aria-selected={isSelected}
                      className={optionClass}
                      disabled={option.disabled}
                      id={`${listboxId}-${index}`}
                      tabIndex={-1}
                      key={option.value || option.label}
                      onClick={() => commit(option.value)}
                      onMouseMove={() => !option.disabled && setActiveIndex(index)}
                      role="option"
                      type="button"
                    >
                      {hasIcons ? (
                        <CavalryIcon name={option.icon || leadingIcon || 'circle'} />
                      ) : null}
                      <PrivateValue as="span" className="cavalry-select-option-label">
                        {option.label}
                      </PrivateValue>
                      <PrivateValue as="small" className="cavalry-select-option-meta">
                        {option.meta}
                      </PrivateValue>
                      {entry.action === 'create' ? (
                        <CavalryIcon name="arrow_forward" />
                      ) : isSelected ? (
                        <CavalryIcon className="categorized-select-check" name="check" />
                      ) : (
                        <span aria-hidden="true" />
                      )}
                    </PrivateValue>
                  );
                })}
              </PrivateValue>
            ))
          ) : (
            <p className="cavalry-select-empty">Nothing to choose from yet.</p>
          )}
        </PrivateValue>,
        document.body
      )
    : null;

  return (
    <PrivateValue
      as="div"
      className={`categorized-select cavalry-select ${compact ? 'is-compact ' : ''}${className}`.trim()}
      ref={rootRef}
    >
      <PrivateValue
        as="button"
        {...rest}
        aria-activedescendant={activeId}
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        className={`categorized-select-trigger cavalry-select-trigger${
          hasIcons ? '' : ' is-plain'
        }`}
        disabled={disabled}
        id={controlId}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={onTriggerKeyDown}
        ref={triggerRef}
        role="combobox"
        type="button"
      >
        {hasIcons ? (
          <CavalryIcon
            className="categorized-select-leading"
            name={selected?.icon || leadingIcon || 'circle'}
          />
        ) : null}
        <PrivateValue as="span" className={selected ? '' : 'placeholder'}>
          {selected?.label || placeholder}
        </PrivateValue>
        <PrivateValue as="small" className="cavalry-select-trigger-meta">
          {selected?.triggerMeta ?? selected?.meta ?? ''}
        </PrivateValue>
        <CavalryIcon
          className="categorized-select-chevron"
          name={compact && disabled ? 'lock' : 'expand_more'}
        />
      </PrivateValue>
      {name ? <input name={name} type="hidden" value={selectedValue} /> : null}
      {menu}
    </PrivateValue>
  );
}

/*
 * Form-driven variant.
 *
 * A few settings forms read their values back through FormData rather than
 * React state, the way an uncontrolled <select> works. This keeps the value
 * locally and publishes it through the hidden input the base component
 * already renders.
 */
export function UncontrolledCavalrySelect({ defaultValue = '', name, onChange, ...props }) {
  const [value, setValue] = useState(String(defaultValue ?? ''));
  return (
    <CavalrySelect
      {...props}
      name={name}
      onChange={(event) => {
        setValue(event.currentTarget.value);
        onChange?.(event);
      }}
      value={value}
    />
  );
}

export default CavalrySelect;
