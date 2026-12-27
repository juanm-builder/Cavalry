import React from 'react';
import { useAmountReveal, useAmountVisibility } from '../app/AmountVisibilityProvider.jsx';
import { financialTextRuns, HIDDEN_AMOUNT, maskFinancialText } from './amount-privacy.js';
import './amount-reveal.css';

function HiddenAmount({ value, svg, chart }) {
  const { revealed, toggle } = useAmountReveal(value);
  function activate(event) {
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) toggle();
  }
  const Element = chart ? 'g' : svg ? 'tspan' : 'span';
  const display = revealed ? value : HIDDEN_AMOUNT;
  return (
    <Element
      role="button"
      tabIndex={chart?.tooltip ? -1 : 0}
      data-amount-reveal={revealed ? 'visible' : 'hidden'}
      aria-pressed={revealed}
      aria-label={revealed ? `Hide this amount, ${value}` : 'Amount hidden'}
      aria-description={revealed ? 'Click to hide it now' : 'Show this amount for 8 seconds'}
      title={revealed ? 'Hide this amount' : 'Show just this amount for 8 seconds'}
      onClick={activate}
      onDoubleClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') activate(event);
      }}
    >
      {chart ? (
        <>
          <text {...chart.label}>{display}</text>
          {/* WebKit does not reliably hit-test SVG text. Keep the target
              inside the label column, clear of the interactive plot. */}
          <rect {...chart.bounds} fill="transparent" pointerEvents="all" />
        </>
      ) : (
        display
      )}
    </Element>
  );
}

function privateProps(props) {
  const result = { ...props };
  for (const key of ['title', 'aria-label', 'aria-description', 'aria-valuetext', 'alt']) {
    if (typeof result[key] === 'string') {
      result[key] = maskFinancialText(result[key], 'Amount hidden');
    }
  }
  return result;
}

// Rich text may contain nested native elements. Redact their display and labels
// without changing link targets, event handlers, input values or component data.
function privateChildren(children, as) {
  // An empty array still counts as children on void elements such as img.
  if (children == null) return children;
  const merged = [];
  React.Children.forEach(children, (child) => {
    const previous = merged.at(-1);
    if (
      (typeof child === 'string' || typeof child === 'number') &&
      (typeof previous === 'string' || typeof previous === 'number')
    ) {
      merged[merged.length - 1] = String(previous) + String(child);
    } else {
      merged.push(child);
    }
  });
  return React.Children.map(merged, (child) => {
    if (typeof child === 'string') {
      if (as === 'option' || as === 'title' || as === 'textarea') return maskFinancialText(child);
      const runs = financialTextRuns(child);
      if (runs.length === 1) return child;
      return runs.map((value, index) =>
        index % 2 ? (
          <HiddenAmount key={index} svg={as === 'text' || as === 'tspan'} value={value} />
        ) : (
          value
        )
      );
    }
    if (
      React.isValidElement(child) &&
      (typeof child.type === 'string' || child.type === React.Fragment)
    ) {
      const props = privateProps(child.props);
      if (child.props.children !== undefined)
        props.children = privateChildren(
          child.props.children,
          child.type === React.Fragment ? as : child.type
        );
      return React.cloneElement(child, props);
    }
    return child;
  });
}

// Summary cards size long totals against the space available in each column.
// Use character count so resizing only needs CSS, including in split view.
export function SummaryAmount({ as = 'strong', children, ...props }) {
  const length = String(children ?? '').length;
  return (
    <PrivateValue
      as={as}
      {...props}
      style={length > 12 ? { '--figure-length': length } : undefined}
    >
      {children}
    </PrivateValue>
  );
}

/** Keep the original element, with no hidden raw values in the DOM. */
export function PrivateValue({ as = 'span', amount = false, chartBounds, children, ...props }) {
  const { amountsHidden } = useAmountVisibility();
  if (!amountsHidden) return React.createElement(as, props, children);
  const maskedProps = privateProps(props);
  if (as === 'text' && chartBounds) {
    const { tooltip, ...bounds } = chartBounds;
    return <HiddenAmount value={children} chart={{ label: maskedProps, bounds, tooltip }} />;
  }
  if (amount) {
    delete maskedProps['aria-label'];
    delete maskedProps['aria-valuenow'];
    delete maskedProps['aria-valuemin'];
    delete maskedProps['aria-valuemax'];
  }
  return React.createElement(
    as,
    maskedProps,
    amount ? (
      <HiddenAmount svg={as === 'text' || as === 'tspan'} value={children} />
    ) : (
      privateChildren(children, as)
    )
  );
}
