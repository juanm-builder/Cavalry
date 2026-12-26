# Dashboard Services

Dashboard services build read-only data for the React dashboard controller and route. They run in the browser without modifying the workbook or accessing Node, Tauri, or the DOM.

## Activity and balances

The Mac Dashboard opens on the workbook year through the selected cutoff date. The Week and Month controls narrow the chart, cash flow, and spending to the current period. Net worth and account balances always reflect the cutoff date. A week can begin in the previous year.

Hover over the chart or use the arrow keys to inspect a date. Open Monthly details or Daily details to see inflows and outflows. Selecting a spending category shows purchases and refunds for that period. Selecting an account shows its starting balance, changes, and balance after each entry. Back returns to the selected row. Customize controls section visibility and centavos and includes Export workbook.

## Services

- `dashboard-activity-view-model-service.js` reads posted transactions, category allocations, and account snapshots for the Mac Dashboard. It carries earlier balances forward, keeps native balances separate from base values, and excludes unresolved currency conversions from cash flow and spending.
- `dashboard-route-view-model-service.js` builds route-level dashboard summaries.
- `dashboard-category-drilldown-view-model-service.js` builds category drilldown modal data.
- `dashboard-flow-drilldown-view-model-service.js` builds flow drilldown modal data.
- `dashboard-view-model-helpers.js` contains shared non-financial label, date, clone, and coercion helpers.

Financial calculations remain in domain/report/budget services. Keep dashboard helpers small and avoid moving ledger math, budget math, transaction posting, or renderer modal behavior here.

Coverage: `tests/application/dashboard-*.test.js`, `tests/application/dashboard-view-model-helpers.test.js`, and `tests/architecture/browser-safe-boundary.test.js`.
