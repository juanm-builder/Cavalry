import React from 'react';
import { CavalryIcon } from './CavalryIcon.jsx';
import { PrivateValue, SummaryAmount } from './PrivateValue.jsx';

export function WorkspaceHeader({ title, icon, className = '', children }) {
  return (
    <header className={`workspace-title ${className}`}>
      <h1>
        <CavalryIcon name={icon} />
        {title}
      </h1>
      {children && <div className="workspace-tools">{children}</div>}
    </header>
  );
}

// Only a figure with a drill-down is a button. Keep the values and labels in
// the same privacy boundary as the corresponding report.
export function WorkspaceFigure({ label, value, tone = '', binding, icon, subtitle }) {
  return (
    <PrivateValue
      as={binding ? 'button' : 'article'}
      type={binding ? 'button' : undefined}
      className={`workspace-figure ${tone}`}
      {...binding}
    >
      <div className="workspace-figure-copy">
        <span className="workspace-figure-label">{label}</span>
        <SummaryAmount as="b">{value}</SummaryAmount>
        {subtitle && <span>{subtitle}</span>}
      </div>
      {icon && <CavalryIcon name={icon} />}
    </PrivateValue>
  );
}
