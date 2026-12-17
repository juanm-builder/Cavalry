import React, { useRef } from 'react';
import { CavalryIcon } from './CavalryIcon.jsx';

export function SearchField({
  className,
  label,
  clearLabel,
  onClear,
  type = 'search',
  ...inputProps
}) {
  const field = useRef(null);

  function clear(event) {
    onClear?.(event);
    field.current?.focus();
  }

  return (
    <div className={`register-search ${className}`} role="search">
      <CavalryIcon name="search" />
      <input
        autoComplete="off"
        aria-label={label}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing || !inputProps.value) return;
          event.preventDefault();
          event.stopPropagation();
          clear(event);
        }}
        ref={field}
        type={type}
        {...inputProps}
      />
      {inputProps.value ? (
        <button
          aria-label={clearLabel}
          className="register-search-clear"
          onClick={clear}
          type="button"
        >
          <CavalryIcon name="close" />
        </button>
      ) : null}
    </div>
  );
}
