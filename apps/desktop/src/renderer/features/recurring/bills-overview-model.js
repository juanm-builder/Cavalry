export function buildBillsOverview(totals, formatMoney) {
  return [
    { label: 'Scheduled', value: formatMoney(totals.scheduled) },
    { label: 'Recorded', value: formatMoney(totals.recorded) },
    { label: 'To review', value: formatMoney(totals.review) }
  ];
}
