/**
 * Structure Detector v2 — Layered Smart Money Concepts (SMC) analysis.
 *
 * Three timeframes, three jobs:
 *
 *   HTF (15-min) → "Which side am I trading today?"
 *     Pivot-based HH/HL or LH/LL classification → BULL / BEAR / NONE bias.
 *     Tracks the most recent Break-of-Structure (BoS) and last swing.
 *
 *   MTF (5-min)  → "Where is the institutional zone we want to enter at?"
 *     Detects fresh FVGs, Order Blocks, Breaker Blocks, fibonacci pullback levels.
 *     Filters zones by HTF bias direction so we never trade against the trend.
 *
 *   LTF (1-min)  → "Has the entry confirmed?"
 *     Looks for rejection wicks, momentum candles, micro-BoS within the MTF zone.
 *     Returns null until confirmation prints — no anticipation.
 *
 * The setup-detector composes these three into a tradeable signal. Without all
 * three layers in agreement the bot stands aside. This is the discipline that
 * makes "1–3 setups a day" achievable instead of overtrading 1m noise.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';

const log = createLogger('Structure');

// ─── Pivot detection (shared) ────────────────────────────────────────────────

/**
 * Find swing highs and lows in a candle series. A pivot is a bar whose high
 * (low) is strictly higher (lower) than `leftBars` before AND `rightBars` after.
 */
function findPivots(candles, leftBars, rightBars) {
  if (!candles || candles.length < leftBars + rightBars + 1) return [];
  const out = [];
  for (let i = leftBars; i < candles.length - rightBars; i++) {
    let isHigh = true, isLow = true;
    for (let l = 1; l <= leftBars; l++) {
      if (candles[i - l].high >= candles[i].high) isHigh = false;
      if (candles[i - l].low  <= candles[i].low ) isLow  = false;
    }
    for (let r = 1; r <= rightBars; r++) {
      if (candles[i + r].high >  candles[i].high) isHigh = false;
      if (candles[i + r].low  <  candles[i].low ) isLow  = false;
    }
    if (isHigh) out.push({ kind: 'H', price: candles[i].high, index: i, date: candles[i].date });
    if (isLow ) out.push({ kind: 'L', price: candles[i].low,  index: i, date: candles[i].date });
  }
  return out;
}

// ─── HTF (15-min) — bias direction ───────────────────────────────────────────

function sma(arr, period) {
  if (arr.length < period) return null;
  return arr.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function classifyHTF(candles15m) {
  if (!candles15m || candles15m.length < 12) {
    return { bias: 'NONE', structure: 'UNDEFINED', reason: 'insufficient 15m bars' };
  }

  // 2-left 1-right: confirms a pivot after just 15m of subsequent price action
  // (vs. old 3-left 2-right which lagged by 30m — too slow for intraday setups).
  const pivots = findPivots(candles15m, 2, 1);
  const highs = pivots.filter(p => p.kind === 'H');
  const lows  = pivots.filter(p => p.kind === 'L');

  if (highs.length < 2 || lows.length < 2) {
    // SMA fallback: early session often has fewer pivots than needed for classic
    // HH/HL classification. Use 5-bar vs 15-bar SMA to get a directional bias
    // from the first 75 minutes of the session instead of waiting for 4+ pivots.
    const closes = candles15m.map(c => c.close);
    const s5  = sma(closes, 5);
    const s15 = sma(closes, 15);
    const lastH = highs[highs.length - 1];
    const lastL = lows[lows.length  - 1];
    const lastClose = closes[closes.length - 1];
    if (s5 != null && s15 != null) {
      const bias = s5 > s15 ? 'BULL' : s5 < s15 ? 'BEAR' : 'NONE';
      return {
        bias,
        structure: 'SMA_TREND',
        pivots,
        lastSwingHigh: lastH?.price ?? null,
        lastSwingLow:  lastL?.price ?? null,
        prevSwingHigh: null,
        prevSwingLow:  null,
        nextOpposingHigh: lastH?.price > lastClose ? lastH.price : null,
        nextOpposingLow:  lastL?.price < lastClose ? lastL.price : null,
        lastBoS: null,
      };
    }
    return { bias: 'NONE', structure: 'UNDEFINED', reason: 'too few pivots', pivots };
  }

  // Last two highs / lows define the recent structure
  const h1 = highs[highs.length - 2], h2 = highs[highs.length - 1];
  const l1 = lows [lows.length  - 2], l2 = lows [lows.length  - 1];
  const hh = h2.price > h1.price;
  const hl = l2.price > l1.price;
  const lh = h2.price < h1.price;
  const ll = l2.price < l1.price;

  let structure = 'UNDEFINED', bias = 'NONE';
  if (hh && hl) { structure = 'TREND_UP';   bias = 'BULL'; }
  else if (lh && ll) { structure = 'TREND_DOWN'; bias = 'BEAR'; }
  else {
    // Mixed pivots → check last close vs midrange of last 10 bars
    const recent = candles15m.slice(-10);
    const mid = (Math.max(...recent.map(c => c.high)) + Math.min(...recent.map(c => c.low))) / 2;
    const last = candles15m[candles15m.length - 1].close;
    if (Math.abs(last - mid) / mid < 0.002) {
      structure = 'RANGE';
      bias = 'NONE';
    } else {
      structure = 'UNDEFINED';
      bias = 'NONE';
    }
  }

  // ── Range boundary detection ──────────────────────────────────────────────
  let rangeHigh = null, rangeLow = null, rangeBias = 'NONE';
  if (structure === 'RANGE') {
    const recent10 = candles15m.slice(-10);
    rangeHigh = Math.max(...recent10.map(c => c.high));
    rangeLow  = Math.min(...recent10.map(c => c.low));
    const h15 = candles15m.map(c => c.high);
    const l15 = candles15m.map(c => c.low);
    const c15 = candles15m.map(c => c.close);
    const atr15 = TechnicalIndicators.ATR(h15, l15, c15, 14) || (rangeHigh - rangeLow) * 0.25;
    const lastC = candles15m[candles15m.length - 1].close;
    if      (lastC <= rangeLow  + atr15 * 0.7) rangeBias = 'BULL';
    else if (lastC >= rangeHigh - atr15 * 0.7) rangeBias = 'BEAR';
  }

  // Most recent Break-of-Structure: did price close above last HTF swing high
  // (bullish BoS) or below last swing low (bearish BoS)?
  const lastClose = candles15m[candles15m.length - 1].close;
  let lastBoS = null;
  if (lastClose > h1.price) {
    lastBoS = { direction: 'BULL', level: h1.price, brokenAt: candles15m.length - 1 };
  } else if (lastClose < l1.price) {
    lastBoS = { direction: 'BEAR', level: l1.price, brokenAt: candles15m.length - 1 };
  }

  // Fallback bias: when pivot pattern is mixed/undefined but a recent BoS is
  // still in force, trade with the BoS until price reclaims the broken level.
  if (bias === 'NONE' && lastBoS) {
    if (lastBoS.direction === 'BULL' && lastClose > lastBoS.level) {
      bias = 'BULL';
      if (structure === 'UNDEFINED') structure = 'BOS_BULL';
    } else if (lastBoS.direction === 'BEAR' && lastClose < lastBoS.level) {
      bias = 'BEAR';
      if (structure === 'UNDEFINED') structure = 'BOS_BEAR';
    }
  }

  // Find the highest unbroken swing high above current price (real upside target
  // for bull setups) and lowest unbroken swing low below (for bear setups).
  // This avoids the bug of capping a bull target at the swing we just broke.
  let nextOpposingHigh = null, nextOpposingLow = null;
  for (let i = highs.length - 1; i >= 0; i--) {
    if (highs[i].price > lastClose) { nextOpposingHigh = highs[i].price; break; }
  }
  for (let i = lows.length - 1; i >= 0; i--) {
    if (lows[i].price < lastClose) { nextOpposingLow = lows[i].price; break; }
  }

  return {
    bias,
    structure,
    pivots,
    lastSwingHigh: h2.price,
    lastSwingLow:  l2.price,
    prevSwingHigh: h1.price,
    prevSwingLow:  l1.price,
    nextOpposingHigh,
    nextOpposingLow,
    lastBoS,
    rangeHigh,
    rangeLow,
    rangeBias,
  };
}

// ─── MTF (5-min) — zone identification ───────────────────────────────────────

/**
 * Fair Value Gap: 3-candle imbalance where C3.low > C1.high (bullish) or
 * C3.high < C1.low (bearish). Returns only fresh, unmitigated gaps.
 */
function findFVGs(candles, maxAge = 30) {
  const out = [];
  if (!candles || candles.length < 5) return out;
  const lastIdx = candles.length - 1;

  const closes = candles.map(c => c.close);
  const highs  = candles.map(c => c.high);
  const lows   = candles.map(c => c.low);
  const atr = TechnicalIndicators.ATR(highs, lows, closes, 14);
  if (!atr) return out;

  const start = Math.max(2, candles.length - maxAge - 2);
  for (let i = start; i < candles.length; i++) {
    const c1 = candles[i - 2], c2 = candles[i - 1], c3 = candles[i];
    const age = lastIdx - i;
    if (age > maxAge) continue;

    // Displacement Filter: the middle candle (c2) must have a body size >= 1.5x ATR
    const body2 = Math.abs(c2.close - c2.open);
    if (body2 < atr * 1.5) continue;

    if (c3.low > c1.high) {
      // Bullish FVG
      const fvg = { type: 'BULL', low: c1.high, high: c3.low, age, formedAt: i, kind: 'FVG' };
      const midpoint = (fvg.high + fvg.low) / 2;
      const mitigated = candles.slice(i + 1).some(c => c.close < midpoint);
      if (!mitigated) out.push(fvg);
    } else if (c3.high < c1.low) {
      // Bearish FVG
      const fvg = { type: 'BEAR', low: c3.high, high: c1.low, age, formedAt: i, kind: 'FVG' };
      const midpoint = (fvg.high + fvg.low) / 2;
      const mitigated = candles.slice(i + 1).some(c => c.close > midpoint);
      if (!mitigated) out.push(fvg);
    }
  }
  return out;
}

/**
 * Order Block: the last opposite-coloured candle before an impulsive move.
 * Identified by checking for a 2× ATR move in the next 3 candles after a
 * candidate candle. Returns the OB's high/low range as the active zone.
 */
function findOrderBlocks(candles, maxAge = 50) {
  const orderBlocks = [];
  const breakerBlocks = [];
  if (!candles || candles.length < 10) return { orderBlocks, breakerBlocks };
  const lastIdx = candles.length - 1;

  const closes = candles.map(c => c.close);
  const highs  = candles.map(c => c.high);
  const lows   = candles.map(c => c.low);
  const atr = TechnicalIndicators.ATR(highs, lows, closes, 14);
  if (!atr || atr <= 0) return { orderBlocks, breakerBlocks };

  const start = Math.max(5, candles.length - maxAge - 5);
  for (let i = start; i <= candles.length - 3; i++) {
    const ob = candles[i - 1];          // candidate OB candle
    const move = candles.slice(i, i + 3); // next 3-candle move
    const moveRange = Math.abs(move[2].close - move[0].open);
    
    // Hardened Filter: move range must be >= 2.5x ATR (increased from 2x)
    // and the largest candle in the move must have a body >= 1.5x ATR
    const maxBody = Math.max(...move.map(c => Math.abs(c.close - c.open)));
    if (moveRange < atr * 2.5 || maxBody < atr * 1.5) continue;

    const isBullish = move[2].close > move[0].open;
    const isBullCandle = ob.close > ob.open;
    // Bullish OB = the last bearish candle before a strong rally
    if (isBullish && isBullCandle)  continue;
    if (!isBullish && !isBullCandle) continue;

    const age = lastIdx - i;
    if (age > maxAge) continue;

    const obZone = {
      type: isBullish ? 'BULL' : 'BEAR',
      low: ob.low,
      high: ob.high,
      age,
      formedAt: i - 1,
      kind: 'OB'
    };

    // Find if and when it was broken
    let brokenAt = -1;
    for (let j = i + 1; j < candles.length; j++) {
      const c = candles[j];
      if (isBullish) {
        if (c.low < obZone.low) {
          brokenAt = j;
          break;
        }
      } else {
        if (c.high > obZone.high) {
          brokenAt = j;
          break;
        }
      }
    }

    if (brokenAt === -1) {
      orderBlocks.push(obZone);
    } else {
      // Flip to Breaker Block
      const breakerZone = {
        type: isBullish ? 'BEAR' : 'BULL', // Bull OB flips to Bear Breaker, Bear OB flips to Bull Breaker
        low: obZone.low,
        high: obZone.high,
        formedAt: obZone.formedAt,
        brokenAt: brokenAt,
        age: lastIdx - brokenAt,
        kind: 'BREAKER'
      };

      // Check if breaker is mitigated later
      let breakerMitigated = false;
      for (let j = brokenAt + 1; j < candles.length; j++) {
        const c = candles[j];
        if (breakerZone.type === 'BULL') {
          if (c.low < breakerZone.low) {
            breakerMitigated = true;
            break;
          }
        } else {
          if (c.high > breakerZone.high) {
            breakerMitigated = true;
            break;
          }
        }
      }

      if (!breakerMitigated) {
        breakerBlocks.push(breakerZone);
      }
    }
  }
  return { orderBlocks, breakerBlocks };
}

/**
 * Liquidity sweep: prior swing high/low was wicked but the candle closed back
 * inside. Classic SMC stop-hunt signature.
 */
function findLiquiditySweeps(candles, lookback = 30) {
  const out = [];
  if (!candles || candles.length < 8) return out;

  const last = candles[candles.length - 1];
  const window = candles.slice(-lookback - 1, -1);
  if (window.length < 5) return out;

  // Volume Confirmation: sweep candle volume must be >= 1.5x of 20-bar average
  const slice20 = candles.slice(-20);
  const avgVol = slice20.reduce((sum, c) => sum + (c.volume || 0), 0) / slice20.length;
  const volumeConfirmed = avgVol > 0 ? (last.volume >= avgVol * 1.5) : true;
  if (!volumeConfirmed) return out;

  const swingHigh = Math.max(...window.map(c => c.high));
  const swingLow  = Math.min(...window.map(c => c.low));

  // Bearish sweep: wicked above swing high, closed back below
  if (last.high > swingHigh && last.close < swingHigh) {
    out.push({ type: 'BEAR', sweptLevel: swingHigh, closeBelow: last.close, formedAt: candles.length - 1 });
  }
  // Bullish sweep: wicked below swing low, closed back above
  if (last.low < swingLow && last.close > swingLow) {
    out.push({ type: 'BULL', sweptLevel: swingLow, closeAbove: last.close, formedAt: candles.length - 1 });
  }
  return out;
}

function fibonacciLevels(swingHigh, swingLow, direction) {
  const range = swingHigh - swingLow;
  if (range <= 0) return null;
  const lvl = (pct) => direction === 'BULL'
    ? swingHigh - range * pct
    : swingLow  + range * pct;
  return {
    fib_382: +lvl(0.382).toFixed(2),
    fib_500: +lvl(0.500).toFixed(2),
    fib_618: +lvl(0.618).toFixed(2),
    fib_786: +lvl(0.786).toFixed(2),
    inDiscountZone(price) { // 50–78.6% pullback
      const a = lvl(0.500), b = lvl(0.786);
      return price >= Math.min(a, b) && price <= Math.max(a, b);
    },
  };
}

function classifyMTF(candles5m, htfBias) {
  if (!candles5m || candles5m.length < 20) {
    return { fvgs: [], orderBlocks: [], breakerBlocks: [], sweeps: [], fibonacci: null, reason: 'insufficient 5m bars' };
  }

  const allFvgs = findFVGs(candles5m, 30);
  const { orderBlocks: allObs, breakerBlocks: allBreakers } = findOrderBlocks(candles5m, 50);
  const sweeps  = findLiquiditySweeps(candles5m, 30);

  // Filter zones by HTF bias — never trade FVG/OB against the trend
  const wantedType = htfBias === 'BULL' ? 'BULL' : htfBias === 'BEAR' ? 'BEAR' : null;
  const fvgs = wantedType ? allFvgs.filter(f => f.type === wantedType) : allFvgs;
  const orderBlocks = wantedType ? allObs.filter(o => o.type === wantedType) : allObs;
  const breakerBlocks = wantedType ? allBreakers.filter(b => b.type === wantedType) : allBreakers;

  // Fibonacci of the most recent 5m swing
  const pivots = findPivots(candles5m, 2, 2);
  let fibonacci = null;
  if (pivots.length >= 2) {
    const last = pivots[pivots.length - 1];
    const prev = pivots[pivots.length - 2];
    if (last.kind !== prev.kind) {
      const sh = Math.max(last.price, prev.price);
      const sl = Math.min(last.price, prev.price);
      fibonacci = fibonacciLevels(sh, sl, htfBias);
    }
  }

  return { fvgs, orderBlocks, breakerBlocks, sweeps, fibonacci };
}

// ─── LTF (1-min) — entry trigger ─────────────────────────────────────────────

/**
 * Inspect the latest 1-min candle for a confirmed entry trigger.
 * Returns null unless a clean rejection / momentum / micro-BoS prints.
 */
function detectLTFTrigger(candles1m, htfBias) {
  if (!candles1m || candles1m.length < 5) return null;
  if (htfBias === 'NONE') return null;

  const c0 = candles1m[candles1m.length - 1];
  const c1 = candles1m[candles1m.length - 2];
  const c2 = candles1m[candles1m.length - 3];

  const body  = Math.abs(c0.close - c0.open);
  const range = c0.high - c0.low;
  if (range <= 0) return null;
  const bodyPct = body / range;

  // Bullish trigger family
  if (htfBias === 'BULL') {
    // 1. Bullish engulfing: c0 closes above c1.high with strong body
    if (c0.close > c1.high && c0.close > c0.open && bodyPct > 0.7) {
      return { type: 'BULL_ENGULF', direction: 'BUY_CALL', triggerPrice: c0.close,
               invalidation: Math.min(c0.low, c1.low) };
    }
    // 2. Pin-bar rejection: long lower wick, close in upper third
    const lowerWick = Math.min(c0.open, c0.close) - c0.low;
    if (lowerWick > body * 1.5 && c0.close > c0.open && c0.close > c0.high - range * 0.33) {
      return { type: 'BULL_PIN', direction: 'BUY_CALL', triggerPrice: c0.close,
               invalidation: c0.low };
    }
    // 3. Micro-BoS: c0 closes above the highest of last 3 highs
    const recentHigh = Math.max(c1.high, c2.high);
    if (c0.close > recentHigh && c0.close > c0.open) {
      return { type: 'BULL_MICRO_BOS', direction: 'BUY_CALL', triggerPrice: c0.close,
               invalidation: Math.min(c0.low, c1.low) };
    }
  }

  // Bearish trigger family
  if (htfBias === 'BEAR') {
    if (c0.close < c1.low && c0.close < c0.open && bodyPct > 0.7) {
      return { type: 'BEAR_ENGULF', direction: 'BUY_PUT', triggerPrice: c0.close,
               invalidation: Math.max(c0.high, c1.high) };
    }
    const upperWick = c0.high - Math.max(c0.open, c0.close);
    if (upperWick > body * 1.5 && c0.close < c0.open && c0.close < c0.low + range * 0.33) {
      return { type: 'BEAR_PIN', direction: 'BUY_PUT', triggerPrice: c0.close,
               invalidation: c0.high };
    }
    const recentLow = Math.min(c1.low, c2.low);
    if (c0.close < recentLow && c0.close < c0.open) {
      return { type: 'BEAR_MICRO_BOS', direction: 'BUY_PUT', triggerPrice: c0.close,
               invalidation: Math.max(c0.high, c1.high) };
    }
  }

  return null;
}

// ─── Public API ──────────────────────────────────────────────────────────────

export class StructureDetector {
  constructor() {
    this.lastBias = null;
  }

  /**
   * Full multi-timeframe analysis. Pass the 1-min view; it handles the rest.
   *
   * @param {{ m1: Array, m5: Array, m15: Array }} view
   * @returns {{ htf, mtf, ltf }}
   */
  analyzeMultiTF(view) {
    const m1  = view.m1;
    const m5  = view.m5;
    const m15 = view.m15;

    const last15m = m15[m15.length - 1]?.date?.getTime();
    const last5m  = m5[m5.length - 1]?.date?.getTime();

    // 1. HTF Analysis (15m) - Cache until new candle
    if (!this._cacheHTF || this._lastHTFTime !== last15m) {
      const slice15 = m15.length > 500 ? m15.slice(-500) : m15;
      this._cacheHTF = classifyHTF(slice15);
      this._lastHTFTime = last15m;
    }
    const htf = this._cacheHTF;

    // 2. MTF Analysis (5m) - Cache until new candle
    if (!this._cacheMTF || this._lastMTFTime !== last5m) {
      const slice5 = m5.length > 500 ? m5.slice(-500) : m5;
      const effectiveBias = htf.bias !== 'NONE' ? htf.bias : (htf.rangeBias || 'NONE');
      this._cacheMTF = classifyMTF(slice5, effectiveBias);
      this._lastMTFTime = last5m;
    }
    const mtf = this._cacheMTF;

    // 3. LTF Analysis (1m) - Always fresh, but only needs 5 bars for patterns
    const slice1 = m1.length > 5 ? m1.slice(-5) : m1;
    const effectiveBias = htf.bias !== 'NONE' ? htf.bias : (htf.rangeBias || 'NONE');
    const ltf = { trigger: detectLTFTrigger(slice1, effectiveBias) };


    if (htf.bias !== this.lastBias) {
      log.info(`HTF bias: ${this.lastBias || 'INIT'} → ${htf.bias} | structure=${htf.structure} | swings=${htf.lastSwingHigh?.toFixed?.(0)}/${htf.lastSwingLow?.toFixed?.(0)}`);
      this.lastBias = htf.bias;
    }

    return { htf, mtf, ltf };
  }

}

// Standalone exports for tests / external composition
export { findPivots, findFVGs, findOrderBlocks, findLiquiditySweeps, fibonacciLevels };

export default StructureDetector;
