/**
 * Structure Detector (Module 2)
 *
 * Detects market structure on 15-min candles using pivot-based analysis:
 *   HH + HL sequence (min 3 pivots) → TREND_UP
 *   LH + LL sequence (min 3 pivots) → TREND_DOWN
 *   Equal highs/lows within 0.1%     → RANGE
 *   Otherwise                         → UNDEFINED
 *
 * Also classifies the current Market Phase:
 *   ACCUMULATION  — Price compressing, ATR shrinking
 *   EXPANSION     — Range break with volume spike
 *   DISTRIBUTION  — Extended move + RSI divergence
 *
 * Provides Fibonacci retracement of the last swing for pullback validation.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';

const log = createLogger('Structure');

export class StructureDetector {
  constructor() {
    this.lastStructure = null;
    this.lastPhase = null;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Pivot Detection
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Find all swing highs and lows in a candle series.
   * A swing high is a bar whose high is higher than the `leftBars` bars before
   * AND the `rightBars` bars after. Vice-versa for swing lows.
   *
   * @param {Array} candles - OHLCV array
   * @param {number} leftBars  — lookback window
   * @param {number} rightBars — lookahead window
   * @returns {Array<{ type: 'HH'|'HL'|'LH'|'LL'|'SH'|'SL', price: number, index: number, date }>}
   */
  findAllPivots(candles, leftBars = 3, rightBars = 2) {
    if (candles.length < leftBars + rightBars + 1) return [];

    const pivots = [];

    for (let i = leftBars; i < candles.length - rightBars; i++) {
      // Check for swing high
      let isSwingHigh = true;
      for (let l = 1; l <= leftBars; l++) {
        if (candles[i - l].high >= candles[i].high) { isSwingHigh = false; break; }
      }
      if (isSwingHigh) {
        for (let r = 1; r <= rightBars; r++) {
          if (candles[i + r].high > candles[i].high) { isSwingHigh = false; break; }
        }
      }

      // Check for swing low
      let isSwingLow = true;
      for (let l = 1; l <= leftBars; l++) {
        if (candles[i - l].low <= candles[i].low) { isSwingLow = false; break; }
      }
      if (isSwingLow) {
        for (let r = 1; r <= rightBars; r++) {
          if (candles[i + r].low < candles[i].low) { isSwingLow = false; break; }
        }
      }

      if (isSwingHigh) pivots.push({ type: 'SH', price: candles[i].high, index: i, date: candles[i].date });
      if (isSwingLow)  pivots.push({ type: 'SL', price: candles[i].low,  index: i, date: candles[i].date });
    }

    return pivots;
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Structure Classification
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Classify market structure from a series of pivots.
   *
   * HH + HL (3+ pivots) = TREND_UP
   * LH + LL (3+ pivots) = TREND_DOWN
   * Equal H & L within 0.1% = RANGE
   *
   * @param {Array} candles15m - 15-min OHLCV candles
   * @returns {{ structure: string, pivots: Array, lastSwingHigh: number, lastSwingLow: number }}
   */
  classify(candles15m) {
    if (!candles15m || candles15m.length < 15) {
      return { structure: 'UNDEFINED', pivots: [], lastSwingHigh: 0, lastSwingLow: 0 };
    }

    const pivots = this.findAllPivots(candles15m, 3, 2);
    if (pivots.length < 3) {
      return { structure: 'UNDEFINED', pivots, lastSwingHigh: 0, lastSwingLow: 0 };
    }

    // Separate highs and lows
    const highs = pivots.filter(p => p.type === 'SH');
    const lows  = pivots.filter(p => p.type === 'SL');

    if (highs.length < 2 || lows.length < 2) {
      return { structure: 'UNDEFINED', pivots, lastSwingHigh: highs[highs.length - 1]?.price || 0, lastSwingLow: lows[lows.length - 1]?.price || 0 };
    }

    // Label highs as HH or LH
    for (let i = 1; i < highs.length; i++) {
      highs[i].label = highs[i].price > highs[i - 1].price ? 'HH' : 'LH';
    }
    // Label lows as HL or LL
    for (let i = 1; i < lows.length; i++) {
      lows[i].label = lows[i].price > lows[i - 1].price ? 'HL' : 'LL';
    }

    // Count consecutive HH/HL vs LH/LL (using the last N pivots)
    const recentHighs = highs.slice(-3);
    const recentLows  = lows.slice(-3);

    const hhCount = recentHighs.filter(h => h.label === 'HH').length;
    const lhCount = recentHighs.filter(h => h.label === 'LH').length;
    const hlCount = recentLows.filter(l => l.label === 'HL').length;
    const llCount = recentLows.filter(l => l.label === 'LL').length;

    // Check for RANGE: recent highs and lows within 0.1% of each other
    const avgPrice = candles15m[candles15m.length - 1].close;
    const tolerance = avgPrice * 0.001; // 0.1%

    const highsInRange = recentHighs.length >= 2 &&
      Math.abs(recentHighs[recentHighs.length - 1].price - recentHighs[recentHighs.length - 2].price) <= tolerance;
    const lowsInRange = recentLows.length >= 2 &&
      Math.abs(recentLows[recentLows.length - 1].price - recentLows[recentLows.length - 2].price) <= tolerance;

    let structure;
    if (highsInRange && lowsInRange) {
      structure = 'RANGE';
    } else if (hhCount >= 2 && hlCount >= 1) {
      structure = 'TREND_UP';
    } else if (lhCount >= 2 && llCount >= 1) {
      structure = 'TREND_DOWN';
    } else if (hhCount >= 1 && hlCount >= 1) {
      structure = 'TREND_UP';   // Weaker but still valid
    } else if (lhCount >= 1 && llCount >= 1) {
      structure = 'TREND_DOWN'; // Weaker but still valid
    } else {
      structure = 'UNDEFINED';
    }

    const lastSwingHigh = highs[highs.length - 1]?.price || 0;
    const lastSwingLow  = lows[lows.length - 1]?.price || 0;

    if (structure !== this.lastStructure) {
      log.info(`Structure: ${this.lastStructure || 'INIT'} → ${structure} | Pivots: ${pivots.length} (${hhCount}HH ${hlCount}HL ${lhCount}LH ${llCount}LL)`);
      this.lastStructure = structure;
    }

    return {
      structure,
      pivots,
      labeledHighs: highs,
      labeledLows: lows,
      lastSwingHigh,
      lastSwingLow,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Market Phase Detection
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Classify the current market phase.
   *
   *   ACCUMULATION  — ATR shrinking, price compressing (BB width < 2%)
   *   EXPANSION     — ATR expanding, volume surge, range break
   *   DISTRIBUTION  — Extended move, RSI divergence, rising ATR
   *
   * @param {Array} candles15m
   * @returns {{ phase: string, atrRatio: number, bbWidth: number }}
   */
  detectPhase(candles15m) {
    if (!candles15m || candles15m.length < 30) {
      return { phase: 'UNDEFINED', atrRatio: 0, bbWidth: 0 };
    }

    const closes = candles15m.map(c => c.close);
    const highs  = candles15m.map(c => c.high);
    const lows   = candles15m.map(c => c.low);

    // ATR ratio: short-term vs long-term
    const atrShort = TechnicalIndicators.ATR(highs, lows, closes, 5);
    const atrLong  = TechnicalIndicators.ATR(highs, lows, closes, 14);
    const atrRatio = atrLong > 0 ? atrShort / atrLong : 1;

    // Bollinger Band width (compression measure)
    const bb = TechnicalIndicators.BollingerBands(closes, 20, 2);
    const bbWidth = bb?.width || 0;

    // Volume ratio
    const volumes = candles15m.map(c => c.volume || 0);
    const volShort = TechnicalIndicators.SMA(volumes, 3) || 0;
    const volLong  = TechnicalIndicators.SMA(volumes, 14) || 1;
    const volRatio = volShort / volLong;

    // RSI for divergence check
    const rsi = TechnicalIndicators.RSI(closes, 14);
    const rsiPrev = TechnicalIndicators.RSI(closes.slice(0, -5), 14);

    let phase;

    if (bbWidth < 2 && atrRatio < 0.8) {
      phase = 'ACCUMULATION';
    } else if (atrRatio > 1.3 && volRatio > 1.2) {
      // Check for distribution: extended move + RSI weakening
      if (rsi && rsiPrev && ((rsi > 70 && rsi < rsiPrev) || (rsi < 30 && rsi > rsiPrev))) {
        phase = 'DISTRIBUTION';
      } else {
        phase = 'EXPANSION';
      }
    } else if (rsi && rsiPrev && Math.abs(rsi - rsiPrev) > 10 && atrRatio > 1.1) {
      phase = 'DISTRIBUTION';
    } else {
      phase = 'EXPANSION'; // Default to expansion if no clear compression
    }

    if (phase !== this.lastPhase) {
      log.info(`Phase: ${this.lastPhase || 'INIT'} → ${phase} | ATR Ratio: ${atrRatio.toFixed(2)} | BB Width: ${bbWidth.toFixed(2)}%`);
      this.lastPhase = phase;
    }

    return { phase, atrRatio: +atrRatio.toFixed(3), bbWidth: +bbWidth.toFixed(2), volRatio: +volRatio.toFixed(2) };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Fibonacci Retracement
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Compute Fibonacci retracement levels of the last swing move.
   * Used by setup detector for pullback validation (38.2%–61.8% zone).
   *
   * @param {number} swingHigh
   * @param {number} swingLow
   * @param {'UP'|'DOWN'} direction — direction of the move
   * @returns {{ fib_382: number, fib_500: number, fib_618: number, inPullbackZone: function }}
   */
  fibonacciLevels(swingHigh, swingLow, direction = 'UP') {
    const range = swingHigh - swingLow;
    if (range <= 0) return null;

    let fib_382, fib_500, fib_618, fib_786;

    if (direction === 'UP') {
      // Retracement from high: pullback levels are below the high
      fib_382 = swingHigh - range * 0.382;
      fib_500 = swingHigh - range * 0.500;
      fib_618 = swingHigh - range * 0.618;
      fib_786 = swingHigh - range * 0.786;
    } else {
      // Retracement from low: pullback levels are above the low
      fib_382 = swingLow + range * 0.382;
      fib_500 = swingLow + range * 0.500;
      fib_618 = swingLow + range * 0.618;
      fib_786 = swingLow + range * 0.786;
    }

    return {
      fib_382: +fib_382.toFixed(2),
      fib_500: +fib_500.toFixed(2),
      fib_618: +fib_618.toFixed(2),
      fib_786: +fib_786.toFixed(2),
      swingHigh,
      swingLow,
      /**
       * Check if a price is within the 38.2%–61.8% retracement zone.
       * @param {number} price
       */
      inPullbackZone(price) {
        const lower = Math.min(fib_382, fib_618);
        const upper = Math.max(fib_382, fib_618);
        return price >= lower && price <= upper;
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  //  Full Analysis
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Run full structure + phase analysis on 15m candles.
   *
   * @param {Array} candles5m - base 5-min candles (will be resampled to 15m internally)
   * @returns {object} { structure, phase, pivots, lastSwingHigh, lastSwingLow, fibonacci, ... }
   */
  analyze(candles5m) {
    // Resample 5m → 15m
    const candles15m = TechnicalIndicators.resample(candles5m, 3);

    const structureResult = this.classify(candles15m);
    const phaseResult     = this.detectPhase(candles15m);

    // Compute Fibonacci retracement of the last swing
    let fibonacci = null;
    if (structureResult.lastSwingHigh > 0 && structureResult.lastSwingLow > 0) {
      const dir = structureResult.structure === 'TREND_UP' ? 'UP' : 'DOWN';
      fibonacci = this.fibonacciLevels(structureResult.lastSwingHigh, structureResult.lastSwingLow, dir);
    }

    return {
      ...structureResult,
      ...phaseResult,
      fibonacci,
    };
  }
}

export default StructureDetector;
