export const BILLS_AGENDA_DAYS = Object.freeze([7, 14, 30, 60]);

export function normalizeAgendaDays(value) {
  const days = Number(value);
  return BILLS_AGENDA_DAYS.includes(days) ? days : 30;
}
