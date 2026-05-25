/**
 * Date & time utilities for Indian market hours, expiry calculations.
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const IST_OFFSET = 5.5 * 60 * 60 * 1000; // +5:30 in ms
export const DAY_MAP = { 'Monday': 1, 'Tuesday': 2, 'Wednesday': 3, 'Thursday': 4, 'Friday': 5 };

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
 * Get the next weekly expiry day (defaults to Tuesday per user config).
 * @param {Date} [from] - starting date, defaults to now
 * @param {number} [targetDayOfWeek] - 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri
 * @returns {Date}
 */
export function getNextWeeklyExpiry(from = null, targetDayOfWeek = 2) {
  const d = from ? new Date(from) : nowIST();
  // Work in IST for day-of-week logic
  const ist = new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const day = ist.getDay();

  const daysUntilTarget = (targetDayOfWeek - day + 7) % 7 || 7;

  let expiryISTDate;
  if (day === targetDayOfWeek) {
    const timeMinutes = ist.getHours() * 60 + ist.getMinutes();
    if (timeMinutes <= 15 * 60 + 30) {
      expiryISTDate = ist;
    } else {
      expiryISTDate = new Date(ist);
      expiryISTDate.setDate(ist.getDate() + 7);
    }
  } else {
    expiryISTDate = new Date(ist);
    expiryISTDate.setDate(ist.getDate() + daysUntilTarget);
  }

  // Return expiry at 15:30 IST = 10:00 UTC so DTE stays positive all trading day
  return new Date(Date.UTC(
    expiryISTDate.getFullYear(),
    expiryISTDate.getMonth(),
    expiryISTDate.getDate(),
    10, 0, 0  // 10:00 UTC = 15:30 IST (market close)
  ));
}

/**
 * Get the monthly expiry (last target day of the month).
 */
export function getMonthlyExpiry(year, month, targetDayOfWeek = 2) {
  const lastDay = new Date(year, month + 1, 0);
  const day = lastDay.getDay();
  const diff = (day - targetDayOfWeek + 7) % 7; 
  lastDay.setDate(lastDay.getDate() - diff);
  return lastDay;
}

/**
 * Calculate days-to-expiry (DTE) from now.
 * @param {string|Date} expiryDate
 * @returns {number} fractional days remaining
 */
export function getDTE(expiryDate, nowOverride = null) {
  const expiry = new Date(expiryDate);
  const now = nowOverride ? new Date(nowOverride) : nowIST();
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
export function getNiftyExpiryPrefix(expiryDate, targetDayOfWeek = 2) {
  const d = new Date(expiryDate);
  const yy = String(d.getFullYear()).slice(2);
  const month = d.getMonth(); // 0-indexed
  const day = String(d.getDate()).padStart(2, '0');

  // Check if this is a monthly expiry
  const monthlyExpiry = getMonthlyExpiry(d.getFullYear(), month, targetDayOfWeek);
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

/**
 * Public holidays loaded from config/holidays.json at startup.
 * Falls back to a static 2026 set if the file is unavailable.
 * To add a new year, edit config/holidays.json — no code change required.
 */
function _loadHolidays() {
  try {
    const raw = readFileSync(
      path.resolve(__dirname, '../../config/holidays.json'),
      'utf-8'
    );
    const data = JSON.parse(raw);
    const all = [];
    for (const year of Object.keys(data)) {
      if (Array.isArray(data[year])) all.push(...data[year]);
    }
    return new Set(all);
  } catch (_) {
    // Static fallback — keeps the system functional if the file is missing
    return new Set([
      '2026-01-26', '2026-02-26', '2026-03-14', '2026-03-26',
      '2026-03-31', '2026-04-03', '2026-04-14', '2026-05-01',
      '2026-06-17', '2026-07-07', '2026-08-15', '2026-08-26',
      '2026-10-02', '2026-10-15', '2026-10-21', '2026-10-22',
      '2026-11-04', '2026-11-10', '2026-12-25'
    ]);
  }
}

const HOLIDAYS = _loadHolidays();

export function isHoliday(date) {
  return HOLIDAYS.has(formatDate(date));
}

export function isTradingDay(date) {
  const day = date.getDay();
  return day !== 0 && day !== 6 && !isHoliday(date);
}
