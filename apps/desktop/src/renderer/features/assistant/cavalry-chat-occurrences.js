import { buildBillsRouteBaseModel } from '../recurring/bills-route-model.js';

// Use the same competing-occurrence scoring and partial amount as the Bills page.
// A requested future month might not yet have a budget sheet.
export function monthRows(workbook, month, today) {
  const sheets = workbook.sheets || [];
  const found = sheets.find(
    (sheet) =>
      (sheet.monthKey ||
        String(workbook.year) + '-' + String(Number(sheet.monthIndex) + 1).padStart(2, '0')) ===
      month
  );
  const sheet = found || { id: 'chat-month-' + month, monthKey: month };
  return buildBillsRouteBaseModel(
    found ? workbook : { ...workbook, sheets: [...sheets, sheet] },
    { sheetId: sheet.id },
    // Chat reads and duplicate checks cover every entry already in the ledger.
    { currentDate: today, includeFuturePayments: true }
  ).rows;
}
