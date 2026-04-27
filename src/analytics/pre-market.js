/**
 * Pre-Market Engine (Module 1)
 *
 * Runs conceptually at 9:00–9:15 AM IST.
 * Computes the key reference levels that all downstream modules rely on:
 *
 *   PDH / PDL         — Previous Day High / Low
 *   Opening Range     — First 15 min high/low after 09:15
 *   Key Zones         — Prior-day swing H/L + round numbers (50pt grid)
 *   FII/DII flow      — Overnight institutional sentiment
 *   India VIX         — Volatility regime
 *   PCR               — Put/Call Ratio
 *   Max Pain          — Options settlement magnet
 */

import { createLogger } from '../utils/logger.js';
import { nowIST } from '../utils/date-utils.js';

const log = createLogger('PreMarket');

export class PreMarketEngine {
  constructor() {
    /** @type {object|null} */
    this.context = null;
    this._orCaptured = false;
    this._todayDate = null;
    /** Reference timestamp ("now") used for date math. Defaults to wall clock; backtests inject the bar's timestamp so PDH/PDL/OR resolve to the simulated day, not real today. */
    this._referenceTs = null;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  PDH / PDL — from the PREVIOUS trading session
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Extract Previous Day High/Low from historical 5-min candles.
   * Looks for the last complete trading day (date !== today).
   *
   * @param {Array} candles5m - historical 5-min OHLCV array
   * @returns {{ pdh: number, pdl: number, prevClose: number }}
   */
  computePDHPDL(candles5m) {
    if (!candles5m || candles5m.length < 20) return { pdh: 0, pdl: 0, prevClose: 0 };

    const today = this._todayStr();

    // Group candles by trading date (YYYY-MM-DD)
    const byDate = new Map();
    for (const c of candles5m) {
      const d = this._dateStr(c.date);
      if (!byDate.has(d)) byDate.set(d, []);
      byDate.get(d).push(c);
    }

    // Find the most recent COMPLETE day that is NOT today
    const dates = [...byDate.keys()].sort();
    let prevDay = null;
    for (let i = dates.length - 1; i >= 0; i--) {
      if (dates[i] !== today) { prevDay = dates[i]; break; }
    }

    if (!prevDay) return { pdh: 0, pdl: 0, prevClose: 0 };

    const dayCandles = byDate.get(prevDay);
    const pdh = Math.max(...dayCandles.map(c => c.high));
    const pdl = Math.min(...dayCandles.map(c => c.low));
    const prevClose = dayCandles[dayCandles.length - 1].close;

    log.info(`PDH/PDL [${prevDay}]: PDH=${pdh.toFixed(1)} PDL=${pdl.toFixed(1)} Close=${prevClose.toFixed(1)}`);
    return { pdh, pdl, prevClose };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Opening Range — first 15 minutes after 09:15
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Capture the Opening Range from today's candles.
   * OR = high/low of the first 15 minutes (09:15–09:30).
   * Should be called repeatedly until captured; becomes immutable once set.
   *
   * @param {Array} candles5m - today's 5-min candles
   * @returns {{ or_high: number, or_low: number } | null}
   */
  captureOpeningRange(candles5m) {
    if (this._orCaptured && this.context?.or_high) {
      return { or_high: this.context.or_high, or_low: this.context.or_low };
    }

    const today = this._todayStr();
    const todayCandles = candles5m.filter(c => this._dateStr(c.date) === today);

    // We need at least 3 candles (09:15, 09:20, 09:25 in 5-min) to define OR
    // But if candles are aggregated differently, use time-based filtering
    const orCandles = todayCandles.filter(c => {
      const d = new Date(c.date);
      const mins = d.getHours() * 60 + d.getMinutes();
      return mins >= 9 * 60 + 15 && mins < 9 * 60 + 30;
    });

    if (orCandles.length < 2) return null; // Not enough data yet

    const or_high = Math.max(...orCandles.map(c => c.high));
    const or_low = Math.min(...orCandles.map(c => c.low));

    this._orCaptured = true;
    log.info(`Opening Range captured: OR_H=${or_high.toFixed(1)} OR_L=${or_low.toFixed(1)} (${orCandles.length} candles)`);

    return { or_high, or_low };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Key Intraday Zones
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Build an array of key price zones for setup detection.
   * Sources:
   *   - PDH, PDL
   *   - OR High, OR Low
   *   - Prior-day swing highs/lows (from 15m pivots)
   *   - Round numbers at 50-point intervals around spot
   *
   * @param {number} spot - current Nifty spot
   * @param {{ pdh, pdl }} pdhl
   * @param {{ or_high, or_low }} or
   * @param {Array} [swingLevels] - additional swing pivots from structure detector
   * @returns {Array<{ price: number, label: string, type: string }>}
   */
  buildZones(spot, pdhl, or, swingLevels = []) {
    const zones = [];

    if (pdhl.pdh) zones.push({ price: pdhl.pdh, label: 'PDH', type: 'resistance' });
    if (pdhl.pdl) zones.push({ price: pdhl.pdl, label: 'PDL', type: 'support' });
    if (pdhl.prevClose) zones.push({ price: pdhl.prevClose, label: 'PrevClose', type: 'pivot' });

    if (or?.or_high) zones.push({ price: or.or_high, label: 'OR_High', type: 'resistance' });
    if (or?.or_low) zones.push({ price: or.or_low, label: 'OR_Low', type: 'support' });

    // Round numbers (50-point grid, ±500 around spot)
    if (spot) {
      const base = Math.round(spot / 50) * 50;
      for (let offset = -500; offset <= 500; offset += 50) {
        const level = base + offset;
        if (level > 0) {
          zones.push({ price: level, label: `R${level}`, type: 'round' });
        }
      }
    }

    // Prior-day swing levels
    for (const sw of swingLevels) {
      zones.push({ price: sw.price, label: sw.label || 'Swing', type: sw.type || 'swing' });
    }

    // De-duplicate (keep tightest cluster within 5 points)
    zones.sort((a, b) => a.price - b.price);
    const unique = [];
    for (const z of zones) {
      if (unique.length === 0 || Math.abs(z.price - unique[unique.length - 1].price) > 5) {
        unique.push(z);
      } else if (z.type !== 'round') {
        // Prefer named levels over round numbers
        unique[unique.length - 1] = z;
      }
    }

    return unique;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Full Context Builder
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Build the complete pre-market context object.
   * Called during initialization and refreshed as OR becomes available.
   *
   * @param {object} params
   * @param {Array}  params.candles5m  — historical 5-min OHLCV
   * @param {number} params.spot       — current Nifty spot price
   * @param {number} params.vix        — India VIX
   * @param {number} params.pcr        — Put/Call Ratio
   * @param {number} params.maxPain    — Max Pain strike
   * @param {object} params.fiiBias    — FII sentiment { sentiment, netFlow }
   * @param {object} [params.futuresData] — { basis, oiBuildup }
   * @returns {object} pre-market context
   */
  build({ candles5m, spot, vix, pcr, maxPain, fiiBias, futuresData, referenceTs = null }) {
    this._referenceTs = referenceTs;
    const today = this._todayStr();

    // Reset on new day
    if (this._todayDate !== today) {
      this._todayDate = today;
      this._orCaptured = false;
      this.context = null;
    }

    const pdhl = this.computePDHPDL(candles5m);
    const or = this.captureOpeningRange(candles5m);
    const zones = this.buildZones(spot, pdhl, or);

    this.context = {
      date: today,
      pdh: pdhl.pdh,
      pdl: pdhl.pdl,
      prevClose: pdhl.prevClose,
      or_high: or?.or_high || 0,
      or_low: or?.or_low || 0,
      orCaptured: this._orCaptured,
      vix: vix || 0,
      pcr: pcr || 0,
      max_pain: maxPain || 0,
      fii_flow: fiiBias?.netFlow || 0,
      fii_sentiment: fiiBias?.sentiment || 'Neutral',
      futures: futuresData || null,
      zones,
      spot,
    };

    return this.context;
  }

  /**
   * Find the nearest zone to the current price.
   * Used by the entry gate to check "price is at a mapped level".
   *
   * @param {number} spot
   * @param {number} [tolerancePct=0.15] — how close (as % of price) to count as "at level"
   * @returns {{ zone: object, distance: number, atLevel: boolean } | null}
   */
  getNearestZone(spot, tolerancePct = 0.15) {
    if (!this.context?.zones || this.context.zones.length === 0) return null;

    let nearest = null;
    let minDist = Infinity;

    for (const z of this.context.zones) {
      const dist = Math.abs(spot - z.price);
      if (dist < minDist) {
        minDist = dist;
        nearest = z;
      }
    }

    const distPct = (minDist / spot) * 100;
    const isAtLevel = distPct <= tolerancePct && nearest.type !== 'round';
    
    return {
      zone: nearest,
      distance: minDist,
      distancePct: +distPct.toFixed(3),
      atLevel: isAtLevel,
    };
  }

  /** Get current context (may be null before build()) */
  getContext() { return this.context; }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  _todayStr() {
    const now = this._referenceTs ? new Date(this._referenceTs) : nowIST();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  }

  _dateStr(dateInput) {
    const d = new Date(dateInput);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
}

export default PreMarketEngine;
