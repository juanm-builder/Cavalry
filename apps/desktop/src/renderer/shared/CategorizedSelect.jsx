import { PrivateValue } from './PrivateValue.jsx';
import React, { useId, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';

import { CavalryIcon } from './CavalryIcon.jsx';
import { manageDialogFocus } from './ModalFocus.jsx';
import { CavalrySelect } from './CavalrySelect.jsx';

const GROUP_ORDER = [
  'Payments & Debt',
  'Everyday Expenses',
  'Lifestyle',
  'Savings & Goals',
  'Income',
  'Other'
];

function asString(value) {
  return String(value == null ? '' : value).trim();
}

export function getCategoryPresentation(option = {}) {
  const label = asString(option.label || option.name) || 'Category';
  const type = asString(option.type).toLowerCase();
  const name = label.toLowerCase();
  if (type === 'income') return { group: 'Income', icon: 'payments' };
  if (type === 'savings') return { group: 'Savings & Goals', icon: 'savings' };
  if (
    type === 'debt' ||
    /(credit|card payment|debt|loan|tax|withholding|mortgage payment)/.test(name)
  ) {
    return {
      group: 'Payments & Debt',
      icon: /tax|withholding/.test(name) ? 'receipt' : 'credit_card'
    };
  }
  if (/(food|grocery|dining|meal)/.test(name)) {
    return { group: 'Everyday Expenses', icon: 'restaurant' };
  }
  if (/(transport|commute|fuel|parking|ride|bus|train)/.test(name)) {
    return { group: 'Everyday Expenses', icon: 'directions_car' };
  }
  if (/(subscription|utility|electric|water|internet|phone|rent|housing)/.test(name)) {
    return { group: 'Everyday Expenses', icon: 'receipt_long' };
  }
  if (
    /(leisure|lifestyle|personal care|shopping|electronic|entertainment|travel|random|other)/.test(
      name
    )
  ) {
    return { group: 'Lifestyle', icon: /personal care/.test(name) ? 'favorite' : 'shopping_bag' };
  }
  if (type === 'expense' || !type) return { group: 'Everyday Expenses', icon: 'category' };
  return { group: 'Other', icon: 'category' };
}

function normalizeOptions(options) {
  return (Array.isArray(options) ? options : [])
    .map((option) => {
      const value = asString(option && (option.value ?? option.id));
      const label = asString(option && (option.label ?? option.name));
      if (!value || !label) return null;
      const presentation = getCategoryPresentation(option);
      return {
        ...option,
        value,
        label,
        ...presentation,
        icon: asString(option.icon) || presentation.icon
      };
    })
    .filter(Boolean);
}

function normalizedCategoryType(value) {
  const type = asString(value).toLowerCase();
  return ['income', 'savings', 'debt'].includes(type) ? type : 'expense';
}

function categoryTypeLabel(value) {
  const type = normalizedCategoryType(value);
  return `${type.charAt(0).toUpperCase()}${type.slice(1)}`;
}

function normalizedCategoryTypes(values, fallback) {
  const types = [
    ...new Set((Array.isArray(values) ? values : []).map(normalizedCategoryType).filter(Boolean))
  ];
  return types.length ? types : [normalizedCategoryType(fallback)];
}

function createdCategoryFromResult(result, payload) {
  if (!(result && result.ok)) return null;
  const categoryId =
    asString(result.category?.id || result.createdCategory?.id) ||
    asString(
      (Array.isArray(result.events) ? result.events : []).find(
        (event) => event?.type === 'category.created'
      )?.categoryId
    );
  if (!categoryId) return null;
  const category =
    result.createdCategory ||
    result.category ||
    (Array.isArray(result.workbook?.categories)
      ? result.workbook.categories.find((item) => asString(item?.id) === categoryId)
      : null) ||
    {};
  return {
    ...category,
    id: categoryId,
    value: categoryId,
    name: asString(category.name || payload.name),
    label: asString(category.name || payload.name),
    type: normalizedCategoryType(category.type || payload.type)
  };
}

function InlineCategoryCreateDialog({
  categoryType,
  categoryTypes,
  createLabel,
  onCancel,
  onCreate,
  parentLabel
}) {
  const inputId = useId();
  const typeInputId = `${inputId}-type`;
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const allowedTypes = normalizedCategoryTypes(categoryTypes, categoryType);
  const [type, setType] = useState(() =>
    allowedTypes.includes(normalizedCategoryType(categoryType))
      ? normalizedCategoryType(categoryType)
      : allowedTypes[0]
  );

  return createPortal(
    <div
      className="categorized-select-create-backdrop"
      onMouseDown={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget && !submitting) onCancel();
      }}
      role="presentation"
    >
      <PrivateValue
        as="section"
        aria-label={createLabel}
        aria-modal="true"
        className="categorized-select-create-dialog"
        ref={manageDialogFocus}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          event.stopPropagation();
          if (!submitting) onCancel();
        }}
        role="dialog"
      >
        <header>
          <CavalryIcon name="new_label" />
          <div>
            <PrivateValue as="h2">{createLabel}</PrivateValue>
            <PrivateValue as="p">
              Add a {categoryTypeLabel(type).toLowerCase()} category without leaving{' '}
              {parentLabel.toLowerCase()}.
            </PrivateValue>
          </div>
        </header>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            event.stopPropagation();
            const trimmedName = name.trim();
            if (!trimmedName || submitting) return;
            setSubmitting(true);
            setError('');
            try {
              const result = await onCreate({
                name: trimmedName,
                postingAccountName: trimmedName,
                type
              });
              if (!(result && result.ok)) {
                setError(
                  result?.errors?.[0]?.message || 'The category could not be created. Try again.'
                );
              }
            } catch (createError) {
              setError(createError?.message || 'The category could not be created. Try again.');
            } finally {
              setSubmitting(false);
            }
          }}
        >
          <label htmlFor={inputId}>Category name</label>
          <input
            data-initial-focus=""
            aria-invalid={!!error}
            aria-describedby={error ? `${inputId}-error` : undefined}
            disabled={submitting}
            id={inputId}
            maxLength="30"
            onChange={(event) => {
              setName(event.target.value);
              setError('');
            }}
            placeholder={type === 'income' ? 'e.g. Freelance income' : 'e.g. Trip fund'}
            required
            value={name}
          />
          {allowedTypes.length > 1 ? (
            <>
              <label htmlFor={typeInputId}>Category type</label>
              <CavalrySelect
                aria-label="Category type"
                disabled={submitting}
                id={typeInputId}
                onChange={(event) => setType(normalizedCategoryType(event.currentTarget.value))}
                options={allowedTypes.map((option) => ({
                  value: option,
                  label: categoryTypeLabel(option)
                }))}
                showLeadingIcon={false}
                value={type}
              />
            </>
          ) : null}
          <small>
            This will be available in every category dropdown. You can add rules and customize it
            later in Categories.
          </small>
          {error ? (
            <PrivateValue
              as="div"
              className="categorized-select-create-error"
              id={`${inputId}-error`}
              role="alert"
            >
              {error}
            </PrivateValue>
          ) : null}
          <footer>
            <button disabled={submitting} onClick={onCancel} type="button">
              Cancel
            </button>
            <PrivateValue
              as="button"
              className="btn btn-primary"
              disabled={!name.trim() || submitting}
              type="submit"
            >
              {submitting ? 'Creating…' : 'Create & select'}
            </PrivateValue>
          </footer>
        </form>
      </PrivateValue>
    </div>,
    document.body
  );
}

export function CategorizedSelect({
  'aria-label': ariaLabel = 'Category',
  clearLabel = '',
  createCategoryType = 'expense',
  createCategoryTypes,
  createLabel = 'Create new category',
  disabled = false,
  id,
  name,
  onChange,
  onCreateCategory,
  onValueChange,
  options = [],
  placeholder = 'Select category',
  value = ''
}) {
  const [creating, setCreating] = useState(false);
  const [createdOptions, setCreatedOptions] = useState([]);
  const allowedCreateTypes = useMemo(
    () => normalizedCategoryTypes(createCategoryTypes, createCategoryType),
    [createCategoryType, createCategoryTypes]
  );
  const normalized = useMemo(() => {
    const provided = normalizeOptions(options);
    const providedIds = new Set(provided.map((option) => option.value));
    const matchingCreated = createdOptions.filter(
      (option) =>
        allowedCreateTypes.includes(normalizedCategoryType(option.type)) &&
        !providedIds.has(asString(option.value || option.id))
    );
    return [...provided, ...normalizeOptions(matchingCreated)];
  }, [allowedCreateTypes, createdOptions, options]);
  const orderedOptions = useMemo(
    () => GROUP_ORDER.flatMap((group) => normalized.filter((option) => option.group === group)),
    [normalized]
  );

  const selectValue = (nextValue) => {
    onValueChange?.(nextValue);
    onChange?.({ target: { value: nextValue }, currentTarget: { value: nextValue } });
  };

  const closeCreator = () => {
    setCreating(false);
  };

  const createCategory = async (payload) => {
    const result = await onCreateCategory?.(payload);
    const category = createdCategoryFromResult(result, payload);
    if (!category) return result;
    setCreatedOptions((current) => [
      ...current.filter((option) => asString(option.value || option.id) !== category.value),
      category
    ]);
    closeCreator();
    selectValue(category.value);
    return result;
  };

  return (
    <>
      <CavalrySelect
        aria-label={ariaLabel}
        clearLabel={clearLabel}
        createLabel={createLabel}
        disabled={disabled}
        id={id}
        leadingIcon="category"
        name={name}
        onChange={(event) => selectValue(event.currentTarget.value)}
        onCreate={typeof onCreateCategory === 'function' ? () => setCreating(true) : undefined}
        options={orderedOptions}
        placeholder={placeholder}
        value={value}
      />
      {creating ? (
        <InlineCategoryCreateDialog
          categoryType={createCategoryType}
          categoryTypes={allowedCreateTypes}
          createLabel={createLabel}
          onCancel={closeCreator}
          onCreate={createCategory}
          parentLabel={ariaLabel}
        />
      ) : null}
    </>
  );
}
