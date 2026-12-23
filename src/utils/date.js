const XLSX = require('xlsx');

/**
 * Today's date in India as YYYY-MM-DD, whatever the server time zone.
 */
const getTodayDateString = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

const toISODate = (year, month, day) => {
  const [y, m, d] = [year, month, day].map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) {
    return '';
  }
  return date.toISOString().split('T')[0];
};

/**
 * Read an uploaded Excel / CSV buffer.
 * Date cells stay as Excel serial numbers and CSV values stay as text, because
 * SheetJS Date objects shift by a day in time zones such as Asia/Kolkata.
 */
const readWorkbook = (buffer) =>
  XLSX.read(buffer, { type: 'buffer', cellDates: false, raw: true, codepage: 65001 });

/**
 * Convert an Excel cell value (serial number or text) to YYYY-MM-DD.
 *
 * @param {number|string|Date} value
 * @param {{ monthFirst?: boolean }} [options] Order used for ambiguous slash dates such as 05/06/2026
 * @returns {string} YYYY-MM-DD, or an empty string when the value is not a valid date
 */
const parseExcelDate = (value, { monthFirst = false } = {}) => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    return toISODate(value.getFullYear(), value.getMonth() + 1, value.getDate());
  }

  if (typeof value === 'number') {
    // Below 10000 (year 1927) it is a plain number such as a year, not a date
    const parsed = value >= 10000 ? XLSX.SSF.parse_date_code(value) : null;
    return parsed ? toISODate(parsed.y, parsed.m, parsed.d) : '';
  }

  const text = typeof value === 'string' ? value.trim() : '';
  const iso = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ].*)?$/);
  if (iso) return toISODate(iso[1], iso[2], iso[3]);

  const local = text.match(/^(\d{1,2})([-/.])(\d{1,2})\2(\d{4})$/);
  if (!local) return '';
  const [, first, separator, second, year] = local;
  const dayFirst = toISODate(year, second, first);
  const monthFirstDate = toISODate(year, first, second);
  return monthFirst && separator === '/' ? monthFirstDate || dayFirst : dayFirst || monthFirstDate;
};

/**
 * Time from a date up to the end date as YY-MM-DD (years-months-days),
 * e.g. 35 days from 2026-11-18 to 2026-12-23 is 00-01-05.
 *
 * @param {string} startDate Date text, e.g. a birth or calving date
 * @param {Date} endDate Reference date at UTC midnight
 * @returns {string} YY-MM-DD, or an empty string when the start is blank, invalid or later than the end
 */
const calculateDiffYYMMDD = (startDate, endDate) => {
  const start = new Date(parseExcelDate(startDate));
  if (Number.isNaN(start.getTime()) || !(start <= endDate)) return '';

  // Start date moved forward by whole months, kept inside shorter months (31 Jan -> 28 Feb)
  const addMonths = (count) => {
    const year = start.getUTCFullYear();
    const month = start.getUTCMonth() + count;
    const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
    return new Date(Date.UTC(year, month, Math.min(start.getUTCDate(), lastDay)));
  };

  let months =
    (endDate.getUTCFullYear() - start.getUTCFullYear()) * 12 + endDate.getUTCMonth() - start.getUTCMonth();
  if (addMonths(months) > endDate) months -= 1;
  const days = Math.floor((endDate - addMonths(months)) / 86400000);

  return [Math.floor(months / 12), months % 12, days].map((n) => String(n).padStart(2, '0')).join('-');
};

module.exports = { getTodayDateString, readWorkbook, parseExcelDate, calculateDiffYYMMDD };
