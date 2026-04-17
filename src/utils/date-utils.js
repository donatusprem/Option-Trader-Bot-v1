/**
 * Date & time utilities for Indian market hours, expiry calculations.
 */

const IST_OFFSET = 5.5 * 60 * 60 * 1000; // +5:30 in ms

/** Get current IST Date */
export function nowIST() {
  // Use locale-aware conversion to always get correct IST regardless of system timezone
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
}

/** Format date as YYYY-MM-DD */
export function formatDate(date) {
  return date.toISOString().split('T')[0];
}

/** Format as YYYY-MM-DD HH:MM:SS */
export function formatDateTime(date) {
  const d = formatDate(date);
  const h = String(date.getHours()).padStart(2, '0');
  const m = String(date.getMinutes()).padStart(2, '0');
  const s = String(date.getSeconds()).padStart(2, '0');
  return `${d} ${h}:${m}:${s}`;
}

/** Check if current time is within market hours (09:15 - 15:30 IST) */
export function isMarketOpen() {
  const now = nowIST();
  const day = now.getDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;

  const hours = now.getHours();
  const minutes = now.getMinutes();
  const timeMinutes = hours * 60 + minutes;

  const openTime = 9 * 60 + 15;   // 09:15
  const closeTime = 15 * 60 + 30;  // 15:30

  return timeMinutes >= openTime && timeMinutes <= closeTime;
}

/** Check if we're in the first hour of trading (09:15 - 10:15) */
export function isFirstHour() {
  const now = nowIST();
  const timeMinutes = now.getHours() * 60 + now.getMinutes();
  return timeMinutes >= 9 * 60 + 15 && timeMinutes < 10 * 60 + 15;
}

/** Check if we're in the last hour of trading (14:30 - 15:30) */
export function isLastHour() {
  const now = nowIST();
  const timeMinutes = now.getHours() * 60 + now.getMinutes();
  return timeMinutes >= 14 * 60 + 30 && timeMinutes <= 15 * 60 + 30;
}

/**
 * Get the next Tuesday (Nifty weekly expiry day).
 * If today is Tuesday, returns today (if market hasn't closed) or next Tuesday.
 * @param {Date} [from] - starting date, defaults to now
 * @returns {Date}
 */
export function getNextWeeklyExpiry(from = null) {
  const d = from ? new Date(from) : nowIST();
  const day = d.getDay();
  const daysUntilTuesday = (2 - day + 7) % 7 || 7;

  // If it's Tuesday and market is still open, this is the expiry
  if (day === 2) {
    const timeMinutes = d.getHours() * 60 + d.getMinutes();
    if (timeMinutes <= 15 * 60 + 30) {
      return new Date(d.getFullYear(), d.getMonth(), d.getDate());
    }
  }

  const expiry = new Date(d);
  expiry.setDate(d.getDate() + (day === 2 ? 7 : daysUntilTuesday));
  return new Date(expiry.getFullYear(), expiry.getMonth(), expiry.getDate());
}

/**
 * Get the last Tuesday of a given month (monthly expiry).
 * @param {number} year
 * @param {number} month - 0-indexed
 */
export function getMonthlyExpiry(year, month) {
  const lastDay = new Date(year, month + 1, 0);
  const day = lastDay.getDay();
  const diff = (day - 2 + 7) % 7; // days back to last Tuesday
  lastDay.setDate(lastDay.getDate() - diff);
  return lastDay;
}

/**
 * Calculate days-to-expiry (DTE) from now.
 * @param {string|Date} expiryDate
 * @returns {number} fractional days remaining
 */
export function getDTE(expiryDate) {
  const expiry = new Date(expiryDate);
  const now = nowIST();
  const msDiff = expiry.getTime() - now.getTime();
  return Math.max(0, msDiff / (1000 * 60 * 60 * 24));
}

/**
 * Convert DTE to time-to-expiry in years (for BSM)
 * Considers trading days only (~252/year)
 * @param {number} dte - calendar days to expiry
 * @returns {number} T in years
 */
export function dteToYears(dte) {
  // Rough conversion: ~252 trading days per year, ~365 calendar
  return dte / 365;
}

/**
 * Generate a Kite-compatible tradingsymbol for a NIFTY option.
 * Format: NIFTY{YY}{MMM}{STRIKE}{CE|PE} for monthly
 *         NIFTY{YY}{M}{DD}{STRIKE}{CE|PE} for weekly
 * Note: Kite uses a compressed format, this is approximate.
 * We'll rely on the instrument search API for exact symbols.
 */
export function getNiftyExpiryPrefix(expiryDate) {
  const d = new Date(expiryDate);
  const yy = String(d.getFullYear()).slice(2);
  const month = d.getMonth(); // 0-indexed
  const day = String(d.getDate()).padStart(2, '0');

  // Check if this is a monthly expiry
  const monthlyExpiry = getMonthlyExpiry(d.getFullYear(), month);
  const isMonthly = d.getDate() === monthlyExpiry.getDate();

  if (isMonthly) {
    const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
    return `NIFTY${yy}${months[month]}`;
  } else {
    // Weekly format: NIFTY{YY}{M}{DD} where M is hex-like (O=Oct, N=Nov, D=Dec)
    const monthCodes = ['1','2','3','4','5','6','7','8','9','O','N','D'];
    return `NIFTY${yy}${monthCodes[month]}${day}`;
  }
}

/** Public holidays — extend as needed (YYYY-MM-DD format) */
const HOLIDAYS_2026 = new Set([
  '2026-01-26', '2026-02-26', '2026-03-14', '2026-03-26',
  '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01',
  '2026-06-17', '2026-07-07', '2026-08-15', '2026-08-26',
  '2026-10-02', '2026-10-15', '2026-10-21', '2026-10-22',
  '2026-11-04', '2026-11-10', '2026-12-25'
]);

export function isHoliday(date) {
  return HOLIDAYS_2026.has(formatDate(date));
}

export function isTradingDay(date) {
  const day = date.getDay();
  return day !== 0 && day !== 6 && !isHoliday(date);
}
