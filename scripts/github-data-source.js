/**
 * GitHub Data Source — pulls NIFTY_F1 (near-month) futures data from
 * aeron7/nifty-banknifty-intraday-data repo.
 *
 * Structure: Year/Month/Day/Day/Symbol.txt
 * Format: Symbol, Date, Time, Open, High, Low, Close, Volume, Open Interest
 */

import { createLogger } from '../src/utils/logger.js';

const log = createLogger('GitHub-Source');
const BASE_URL = 'https://raw.githubusercontent.com/aeron7/nifty-banknifty-intraday-data/master';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export default class GitHubSource {
  constructor() {}

  /**
   * Fetches data for a specific date range.
   * Note: This is slow because it fetches day-by-day.
   */
  async fetchRange(startStr, endStr) {
    const start = new Date(startStr);
    const end = new Date(endStr);
    const allCandles = [];

    let current = new Date(start);
    while (current <= end) {
      const candles = await this.fetchDay(current);
      if (candles.length > 0) {
        allCandles.push(...candles);
      }
      current.setDate(current.getDate() + 1);
    }

    return allCandles;
  }

  async fetchDay(date) {
    const year = date.getFullYear();
    const monthIdx = date.getMonth();
    const month = MONTHS[monthIdx];
    const dayNum = date.getDate().toString().padStart(2, '0');
    const dayStr = `${dayNum}${month}`; // e.g. 03JAN

    // URL: Year/Month/DayStr/DayStr/NIFTY_F1.txt
    const url = `${BASE_URL}/${year}/${month}/${dayStr}/${dayStr}/NIFTY_F1.txt`;

    try {
      const response = await fetch(url);
      if (!response.ok) {
        if (response.status === 404) {
          // Normal for weekends/holidays
          return [];
        }
        throw new Error(`HTTP ${response.status}`);
      }

      const text = await response.text();
      return this.parseCsv(text);
    } catch (err) {
      log.warn(`Failed to fetch ${url}: ${err.message}`);
      return [];
    }
  }

  parseCsv(text) {
    const lines = text.trim().split('\n');
    return lines.map(line => {
      const [symbol, dateStr, time, o, h, l, c, v, oi] = line.split(',');
      
      // Date format in CSV: YYYYMMDD (e.g. 20210201)
      // Time format: HH:MM
      const year = dateStr.substring(0, 4);
      const month = dateStr.substring(4, 6);
      const day = dateStr.substring(6, 8);
      const isoDate = `${year}-${month}-${day}T${time}:00+0530`;

      return {
        date: isoDate,
        open: parseFloat(o),
        high: parseFloat(h),
        low: parseFloat(l),
        close: parseFloat(c),
        volume: parseInt(v),
        oi: parseInt(oi) || 0,
        source: 'github-aeron7'
      };
    });
  }
}
