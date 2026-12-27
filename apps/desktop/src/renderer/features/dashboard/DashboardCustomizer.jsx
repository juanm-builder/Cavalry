import React, { useState } from 'react';
import { useActionBindings } from '../../shared/action-binding.jsx';
import { DashboardDialog } from './DashboardElements.jsx';
import { normalizeDashboardLayout } from './dashboard-route-model.js';

const choices = {
  command: 'Net worth and cash flow',
  flows: 'Cash flow chart',
  spending: 'Spending by category',
  money_shape: 'Account balances',
  centavos: 'Show centavos'
};

export function dashboardPreferences(layout) {
  const settings = Object.fromEntries(
    normalizeDashboardLayout(layout, { includePreferences: true }).map(({ id, visible }) => [
      id,
      visible
    ])
  );
  // Older workbooks used one switch for both the chart and the category list.
  return {
    ...settings,
    spending: settings.spending ?? settings.flows,
    centavos: settings.centavos ?? true
  };
}

export function DashboardCustomizer({ layout }) {
  const { dispatch } = useActionBindings();
  const [draft, setDraft] = useState(() => dashboardPreferences(layout));
  const close = () => dispatch('close-dashboard-customizer');
  const apply = () =>
    dispatch('apply-dashboard-layout', {
      layout: Object.keys(choices).map((id) => ({ id, visible: draft[id] }))
    });
  return (
    <DashboardDialog title="Customize dashboard" caption="Dashboard" onClose={close}>
      <div className="cv-settings">
        {Object.entries(choices).map(([id, text]) => (
          <label key={id}>
            <input
              type="checkbox"
              checked={draft[id]}
              onChange={(e) => setDraft({ ...draft, [id]: e.target.checked })}
            />
            {text}
          </label>
        ))}
      </div>
      <div className="cv-buttons">
        <button
          type="button"
          className="cv-reset"
          onClick={() => setDraft(dashboardPreferences([]))}
        >
          Reset defaults
        </button>
        <button type="button" className="cv-cancel" onClick={close}>
          Cancel
        </button>
        <button type="button" className="cv-ok" onClick={apply}>
          Apply
        </button>
      </div>
      <button
        type="button"
        className="export-link"
        onClick={() => {
          close();
          dispatch('export-workbook');
        }}
      >
        Export workbook
      </button>
    </DashboardDialog>
  );
}
