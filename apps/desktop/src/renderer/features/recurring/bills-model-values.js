import { formatCurrencyAmount } from '../../shared/currency-format.js';

export function asArray(value) {
  return Array.isArray(value) ? value : [];
}

export function asString(value) {
  return String(value == null ? '' : value).trim();
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

export function normalizeDateKey(value) {
  let source = value;
  if (source && typeof source.toISOString === 'function') {
    try {
      source = source.toISOString();
    } catch (_error) {
      return '';
    }
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(asString(source));
  if (!match) return '';
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) return '';
  return `${match[1]}-${match[2]}-${match[3]}`;
}

export function dateOrdinal(value) {
  const date = normalizeDateKey(value);
  if (!date) return 0;
  const year = Number(date.slice(0, 4));
  const month = Number(date.slice(5, 7));
  const day = Number(date.slice(8, 10));
  let total =
    365 * (year - 1) +
    Math.floor((year - 1) / 4) -
    Math.floor((year - 1) / 100) +
    Math.floor((year - 1) / 400);
  for (let currentMonth = 1; currentMonth < month; currentMonth += 1) {
    total += daysInMonth(year, currentMonth);
  }
  return total + day;
}

export function addDaysToDate(value, amount) {
  const date = normalizeDateKey(value);
  if (!date) return '';
  const next = new Date(
    Date.UTC(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10)))
  );
  next.setUTCDate(next.getUTCDate() + Number(amount || 0));
  return next.toISOString().slice(0, 10);
}

export function addMonthsToDate(value, amount) {
  const date = normalizeDateKey(value);
  if (!date) return '';
  const sourceYear = Number(date.slice(0, 4));
  const sourceMonth = Number(date.slice(5, 7));
  const sourceDay = Number(date.slice(8, 10));
  const target = new Date(Date.UTC(sourceYear, sourceMonth - 1 + Number(amount || 0), 1));
  const targetYear = target.getUTCFullYear();
  const targetMonth = target.getUTCMonth() + 1;
  const targetDay = Math.min(sourceDay, daysInMonth(targetYear, targetMonth));
  return `${String(targetYear).padStart(4, '0')}-${String(targetMonth).padStart(2, '0')}-${String(
    targetDay
  ).padStart(2, '0')}`;
}

export function getNextCandidateDueDate(lastSeenDate, frequency, today) {
  const anchorDate = normalizeDateKey(lastSeenDate);
  const currentDate = normalizeDateKey(today);
  if (!anchorDate) return currentDate;
  if (!currentDate || anchorDate >= currentDate) return anchorDate;

  const normalizedFrequency = asString(frequency).toLowerCase();
  const dayInterval =
    normalizedFrequency === 'weekly'
      ? 7
      : ['every 2 weeks', 'biweekly', 'every two weeks'].includes(normalizedFrequency)
        ? 14
        : 0;
  if (dayInterval) {
    const elapsedDays = Math.max(0, dateOrdinal(currentDate) - dateOrdinal(anchorDate));
    const intervals = Math.max(1, Math.ceil(elapsedDays / dayInterval));
    return addDaysToDate(anchorDate, intervals * dayInterval);
  }

  const monthInterval =
    normalizedFrequency === 'quarterly'
      ? 3
      : ['yearly', 'annual', 'annually'].includes(normalizedFrequency)
        ? 12
        : normalizedFrequency === 'one-time' || normalizedFrequency === 'one time'
          ? 0
          : 1;
  if (!monthInterval) return currentDate;

  const monthDifference =
    (Number(currentDate.slice(0, 4)) - Number(anchorDate.slice(0, 4))) * 12 +
    (Number(currentDate.slice(5, 7)) - Number(anchorDate.slice(5, 7)));
  let intervals = Math.max(1, Math.floor(monthDifference / monthInterval));
  let candidate = addMonthsToDate(anchorDate, intervals * monthInterval);
  if (candidate < currentDate) {
    intervals += 1;
    candidate = addMonthsToDate(anchorDate, intervals * monthInterval);
  }
  return candidate || currentDate;
}

export function formatMoney(value, currency) {
  const code = asString(currency).toUpperCase() || 'PHP';
  try {
    return formatCurrencyAmount(Number(value) || 0, code);
  } catch (_error) {
    return `${code} ${(Number(value) || 0).toFixed(2)}`;
  }
}

function getWorkbookYear(workbook, today) {
  const candidate = Math.trunc(Number(workbook && workbook.year));
  return candidate >= 1000 && candidate <= 9999 ? candidate : Number(today.slice(0, 4));
}

export function getSheetMonthKey(workbook, sheet, today = '') {
  const direct = asString(sheet && sheet.monthKey);
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(direct)) return direct;
  const year = getWorkbookYear(workbook, today || `${new Date().getFullYear()}-01-01`);
  const monthIndex = Math.max(0, Math.min(11, Number(sheet && sheet.monthIndex) || 0));
  return `${String(year).padStart(4, '0')}-${String(monthIndex + 1).padStart(2, '0')}`;
}
