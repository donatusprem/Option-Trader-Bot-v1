/**
 * Context Engine v3 — Stateful Market Context.
 *
 * This engine manages the lifecycle of multiple indicator subsystems:
 *   - AVWAP (Session, PDH, PDL, OR)
 *   - Volume Profile (Session + Lookback)
 *   - Macro Context (VIX spikes)
 *
 * It produces a unified "Snapshot" that the ConfluenceDetector uses to find
 * high-probability zones.
 */

import { AVWAPEngine } from '../indicators/avwap.js';
import { VolumeProfileEngine } from './volume-profile.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('ContextEngine');

export class ContextEngine {
  constructor() {
    this.avwap = new AVWAPEngine();
    this.volumeProfile = new VolumeProfileEngine(0.5); // 0.5 tick for Nifty
    
    // State tracking
    this.curDayDate = null;
    this.curDayHigh = -Infinity;
    this.curDayLow = Infinity;
    this.prevDayHigh = null;
    this.prevDayLow = null;
    
    // Opening Range state
    this.orHigh = null;
    this.orLow = null;
    this.orSettled = false;
  }

  /**
   * Update the engine with a new candle.
   * Best used with FUTURES candles for volume-weighted signals.
   * 
   * @param {object} candle - {date, open, high, low, close, volume}
   * @param {object} ctx - {indiaVIX}
   * @returns {object} snapshot
   */
  update(candle, ctx = {}) {
    if (!candle) return null;
    
    const barDate = candle.date.toISOString().split('T')[0];
    const tMin = candle.date.getUTCHours() * 60 + candle.date.getUTCMinutes();
    
    // 1. Handle Daily Roll
    if (barDate !== this.curDayDate) {
      this._handleDailyRoll(barDate, candle);
    }

    // 2. Track Intraday Extremes
    if (candle.high > this.curDayHigh) this.curDayHigh = candle.high;
    if (candle.low < this.curDayLow) this.curDayLow = candle.low;

    // 3. Opening Range Logic (09:15 - 09:30 IST)
    // In our datasets, 09:15 IST is usually 03:45 UTC or similar.
    // Let's use relative time or explicit session-start markers if available.
    // Assuming 09:30 is 15 mins after session start.
    if (!this.orSettled && tMin >= 9 * 60 + 30) {
      this.orHigh = this.curDayHigh;
      this.orLow = this.curDayLow;
      this.orSettled = true;
      
      // Add OR anchors to AVWAP
      this.avwap.addAnchor('or_high', { ...candle, high: this.orHigh, low: this.orHigh, close: this.orHigh }, { type: 'opening-range-high' });
      this.avwap.addAnchor('or_low', { ...candle, high: this.orLow, low: this.orLow, close: this.orLow }, { type: 'opening-range-low' });
      log.info(`OR Settled: ${this.orLow.toFixed(0)} - ${this.orHigh.toFixed(0)}`);
    }

    // 4. Update Sub-Engines
    this.avwap.update(candle);
    this.volumeProfile.addCandle(candle);

    // 5. Build Snapshot
    return this.getSnapshot(ctx);
  }

  _handleDailyRoll(newDate, firstCandle) {
    if (this.curDayDate !== null) {
      this.prevDayHigh = this.curDayHigh;
      this.prevDayLow = this.curDayLow;
      log.info(`Roll: Yesterday H=${this.prevDayHigh.toFixed(0)}, L=${this.prevDayLow.toFixed(0)}`);
    }
    
    this.curDayDate = newDate;
    this.curDayHigh = firstCandle.high;
    this.curDayLow = firstCandle.low;
    this.orHigh = null;
    this.orLow = null;
    this.orSettled = false;

    // Reset AVWAP anchors for new session
    this.avwap.clear();
    this.avwap.addAnchor('session', firstCandle, { type: 'session-open' });
    
    if (this.prevDayHigh != null) {
      this.avwap.addAnchor('pdh', { ...firstCandle, high: this.prevDayHigh, low: this.prevDayHigh, close: this.prevDayHigh }, { type: 'prior-day-high' });
    }
    if (this.prevDayLow != null) {
      this.avwap.addAnchor('pdl', { ...firstCandle, high: this.prevDayLow, low: this.prevDayLow, close: this.prevDayLow }, { type: 'prior-day-low' });
    }
    
    this.volumeProfile.reset();
  }

  getSnapshot(ctx = {}) {
    return {
      timestamp: this.curDayDate,
      avwap: this.avwap.snapshot(),
      vp: this.volumeProfile.getLevels(),
      extremes: {
        pdh: this.prevDayHigh,
        pdl: this.prevDayLow,
        or_h: this.orHigh,
        or_l: this.orLow
      },
      macro: {
        vix: ctx.indiaVIX || null
      }
    };
  }
}

export default ContextEngine;
