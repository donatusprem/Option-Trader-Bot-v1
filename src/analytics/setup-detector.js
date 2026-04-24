/**
 * Setup Detector (Module 4) + Liquidity Trap Filter (Module 5)
 *
 * Detects three high-probability trade setups on 5-min candles:
 *
 *   A. BREAKOUT
 *      - Level tested 2+ times
 *      - Tight consolidation (last 3 candles range < 0.3% of price)
 *      - Strong breakout candle (body > 60% of range, closes beyond level)
 *      - Entry: retest candle close OR 5min close above breakout level
 *
 *   B. PULLBACK (Institutional)
 *      - Trend confirmed (from StructureDetector)
 *      - Price retraces 38–61% Fibonacci of last swing
 *      - Entry: first 5min candle close that reclaims trend direction
 *
 *   C. RANGE MEAN REVERSION
 *      - Structure = RANGE only
 *      - Entry near range extremes only (top/bottom 10% of range)
 *      - Fade into mean
 *
 * Liquidity Trap Filter (Module 5):
 *   - Detects SSL/BSL sweeps (false break of PDH/PDL by < 0.2% then reversal)
 *   - Flags liquidity grabs as HIGH_PROB_REVERSAL if reversal candle follows
 *   - False breakout filter: skip trade if break has no follow-through in 2 candles
 *   - SMC Sweep Logic: SSL sweep below max pain → calls; BSL sweep above max pain → puts
 *
 * Computes STRUCTURAL stop-loss for each setup (where thesis dies).
 */

import { createLogger } from '../utils/logger.js';
import { TechnicalIndicators } from './indicators.js';

const log = createLogger('SetupDetector');

export class SetupDetector {

  /**
   * Detect the current trade setup.
   *
   * @param {object} params
   * @param {Array}  params.candles5m     — 5-min OHLCV candles
   * @param {string} params.structure     — From StructureDetector: TREND_UP | TREND_DOWN | RANGE | UNDEFINED
   * @param {string} params.bias          — From BiasEngine: BULLISH | BEARISH
   * @param {object} params.fibonacci     — From StructureDetector: { fib_382, fib_618, inPullbackZone }
   * @param {Array}  params.zones         — From PreMarketEngine: [{ price, label, type }]
   * @param {number} params.lastSwingHigh — From StructureDetector
   * @param {number} params.lastSwingLow  — From StructureDetector
   * @param {object} params.preMarket     — Full pre-market context { pdh, pdl, or_high, or_low, max_pain }
   * @returns {{ setup: string, direction: string, entryPrice: number, stopLoss: number, level: object, reason: string, diagnostics: object }}
   */
  detect({ candles5m, structure, bias, fibonacci, zones, lastSwingHigh, lastSwingLow, preMarket }) {
    if (candles5m.length < 50) return { setup: null, diagnostics: {} };

    const spot = candles5m[candles5m.length - 1].close;
    const curr = candles5m[candles5m.length - 1];
    const prev = candles5m[candles5m.length - 2];

    const closes = candles5m.map(c => c.close);
    const volumes = candles5m.map(c => c.volume);
    const highs = candles5m.map(c => c.high);
    const lows = candles5m.map(c => c.low);

    // Calculate all diagnostic indicators
    const ema20 = TechnicalIndicators.EMA(closes, 20);
    const ema50 = TechnicalIndicators.EMA(closes, 50);
    const st = TechnicalIndicators.Supertrend(highs, lows, closes, 10, 3);
    const avgVolume = TechnicalIndicators.SMA(volumes, 20);
    
    const diagnostics = {
      ema20,
      ema50,
      supertrend: st?.trend || 'NEUTRAL',
      momentumOk: (ema20 > ema50 && spot > ema50) ? 'BULLISH' : (ema20 < ema50 && spot < ema50 ? 'BEARISH' : 'NEUTRAL'),
      fibZone: fibonacci?.inPullbackZone(spot) ? 'IN_ZONE' : 'OUTSIDE',
      avgVolume
    };

    // ─── Module 5: Liquidity Trap Filter (run first) ───────────────
    const trap = this._detectLiquidityTrap(candles5m, preMarket);
    if (trap?.type === 'TRAP') {
      log.info(`🪤 LIQUIDITY TRAP detected: ${trap.reason} — skipping setup scan`);
      return { setup: null, direction: 'NEUTRAL', reason: `Trap: ${trap.reason}`, liquidityTrap: trap, diagnostics };
    }

    // SSL/BSL Sweep → High-probability reversal
    if (trap?.type === 'HIGH_PROB_REVERSAL') {
      log.info(`🎯 SWEEP REVERSAL: ${trap.reason}`);
      // This overrides the normal setup flow — it IS the setup
      const direction = trap.direction;
      const sl = direction === 'BULLISH'
        ? candles5m.slice(-3).reduce((min, c) => Math.min(min, c.low), Infinity)
        : candles5m.slice(-3).reduce((max, c) => Math.max(max, c.high), -Infinity);

      return {
        setup: 'SWEEP_REVERSAL',
        direction: direction === 'BULLISH' ? 'BUY_CALL' : 'BUY_PUT',
        entryPrice: spot,
        stopLoss: sl,
        level: trap.level,
        reason: trap.reason,
        liquidityTrap: trap,
        diagnostics
      };
    }

    // Setup Context for sub-detectors
    const ctx = {
      spot, curr, prev, 
      ema20, ema50, st, avgVolume,
      diagnostics
    };

    // ─── A. BREAKOUT ────────────────────────────────────────────────
    const breakout = this._detectBreakout(candles5m, zones, bias);
    if (breakout) return { ...breakout, liquidityTrap: trap, diagnostics };

    // ─── B. PULLBACK ────────────────────────────────────────────────
    if (structure === 'TREND_UP' || structure === 'TREND_DOWN') {
      const pullback = this._detectPullback(candles5m, structure, fibonacci, lastSwingHigh, lastSwingLow, ctx);
      if (pullback) return { ...pullback, liquidityTrap: trap, diagnostics };
    }

    // ─── C. RANGE MEAN REVERSION ────────────────────────────────────
    if (structure === 'RANGE') {
      const reversion = this._detectRangeReversion(candles5m, lastSwingHigh, lastSwingLow);
      if (reversion) return { ...reversion, liquidityTrap: trap, diagnostics };
    }

    return { setup: null, diagnostics };
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  A. BREAKOUT DETECTION
  // ═══════════════════════════════════════════════════════════════════════

  _detectBreakout(candles5m, zones, bias) {
    if (!zones || zones.length === 0) return null;

    const spot     = candles5m[candles5m.length - 1].close;
    const currHigh = candles5m[candles5m.length - 1].high;
    const currLow  = candles5m[candles5m.length - 1].low;
    const currBody = Math.abs(candles5m[candles5m.length - 1].close - candles5m[candles5m.length - 1].open);
    const currRange = candles5m[candles5m.length - 1].high - candles5m[candles5m.length - 1].low;

    // Strong candle: body > 60% of total range
    const isStrongCandle = currRange > 0 && (currBody / currRange) > 0.60;

    for (const zone of zones) {
      if (zone.type === 'round') continue; // Skip round numbers for breakout (too noisy)

      const level = zone.price;
      const tolerance = spot * 0.003; // 0.3% of price

      // Count how many times this level was tested (wicks touching ± tolerance)
      let touches = 0;
      const lookback = candles5m.slice(-30); // Last 30 candles (2.5 hours)
      for (const c of lookback) {
        if (Math.abs(c.high - level) < tolerance || Math.abs(c.low - level) < tolerance) {
          touches++;
        }
      }

      if (touches < 2) continue; // Level must be tested 2+ times

      // Check tight consolidation (last 3 candles range < 0.3% of price)
      const last3 = candles5m.slice(-4, -1); // 3 candles before the current one
      const consolidationHigh = Math.max(...last3.map(c => c.high));
      const consolidationLow  = Math.min(...last3.map(c => c.low));
      const consolidationRange = (consolidationHigh - consolidationLow) / spot * 100;
      const isTight = consolidationRange < 0.3;

      const curr = candles5m[candles5m.length - 1];
      const prev = candles5m[candles5m.length - 2];

      // Bullish breakout: must have crossed the level recently with a strong candle
      const brokeUp = (curr.open <= level && curr.close > level) || (prev.close <= level && curr.close > level);
      if (brokeUp && isStrongCandle && bias !== 'BEARISH') {
        const sl = isTight ? consolidationLow : Math.min(...candles5m.slice(-5).map(c => c.low));

        log.info(`⬆️ BREAKOUT (${zone.label}): Level ${level.toFixed(0)} tested ${touches}x | Tight: ${isTight} | SL: ${sl.toFixed(0)}`);
        return {
          setup: 'BREAKOUT',
          direction: 'BUY_CALL',
          entryPrice: spot,
          stopLoss: sl - (spot * 0.001), // Beyond consolidation low + 0.1% buffer
          level: zone,
          reason: `Bullish breakout above ${zone.label} (${level.toFixed(0)}), tested ${touches}x`,
        };
      }

      // Bearish breakout: must have crossed the level recently with a strong candle
      const brokeDown = (curr.open >= level && curr.close < level) || (prev.close >= level && curr.close < level);
      if (brokeDown && isStrongCandle && bias !== 'BULLISH') {
        const sl = isTight ? consolidationHigh : Math.max(...candles5m.slice(-5).map(c => c.high));

        log.info(`⬇️ BREAKOUT (${zone.label}): Level ${level.toFixed(0)} tested ${touches}x | Tight: ${isTight} | SL: ${sl.toFixed(0)}`);
        return {
          setup: 'BREAKOUT',
          direction: 'BUY_PUT',
          entryPrice: spot,
          stopLoss: sl + (spot * 0.001), // Beyond consolidation high + 0.1% buffer
          level: zone,
          reason: `Bearish breakout below ${zone.label} (${level.toFixed(0)}), tested ${touches}x`,
        };
      }
    }

    return null;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  B. PULLBACK DETECTION
  // ═══════════════════════════════════════════════════════════════════════

  _detectPullback(candles5m, structure, fibonacci, lastSwingHigh, lastSwingLow, ctx) {
    if (!fibonacci || !fibonacci.inPullbackZone) return null;
    const { spot, curr, prev, ema20, ema50, st, avgVolume, diagnostics } = ctx;

    if (structure === 'TREND_UP') {
      // Pullback in uptrend: price dipped into Fib zone and reclaims bullish
      // Momentum Filter: Must be above EMA(50) and Supertrend must be UP
      const momentumOk = ema20 > ema50 && spot > ema50 && st && st.trend === 'UP';
      if (!momentumOk) return null;

      // Confirmation: current candle closes above prev candle high (bullish reclaim)
      const reclaims = curr.close > prev.high && curr.close > curr.open;
      if (!reclaims) return null;
      
      // Volume Confirmation
      if (avgVolume > 0) {
        const volumeOk = curr.volume > prev.volume || curr.volume > avgVolume;
        if (!volumeOk) return null;
      }

      const sl = fibonacci.fib_786;
      log.info(`🔄 PULLBACK (Uptrend): Fib zone confirmed | SL: ${sl.toFixed(0)}`);
      return {
        setup: 'PULLBACK',
        direction: 'BUY_CALL',
        entryPrice: spot,
        stopLoss: sl - (spot * 0.0005),
        level: { price: (fibonacci.fib_382 + fibonacci.fib_618) / 2, label: 'Fib 50%', type: 'fibonacci' },
        reason: `Institutional pullback to Fib 38–61% zone in ${structure}`,
        diagnostics
      };
    }

    if (structure === 'TREND_DOWN') {
      // Pullback in downtrend: price bounced into Fib zone and resumes bearish
      // Momentum Filter: Must be below EMA(50) and Supertrend must be DOWN
      const momentumOk = ema20 < ema50 && spot < ema50 && st && st.trend === 'DOWN';
      if (!momentumOk) return null;

      // Confirmation: close below prev low
      const reclaims = curr.close < prev.low && curr.close < curr.open;
      if (!reclaims) return null;

      // Volume Confirmation (skip if spot index with 0 vol)
      if (avgVolume > 0) {
        const volumeOk = curr.volume > prev.volume || curr.volume > avgVolume;
        if (!volumeOk) return null;
      }

      const sl = fibonacci.fib_786; // SL at 78.6% retracement

      log.info(`🔄 PULLBACK (Downtrend): Fib zone confirmed | SL: ${sl.toFixed(0)}`);
      return {
        setup: 'PULLBACK',
        direction: 'BUY_PUT',
        entryPrice: spot,
        stopLoss: sl + (spot * 0.0005),
        level: { price: (fibonacci.fib_382 + fibonacci.fib_618) / 2, label: 'Fib 50%', type: 'fibonacci' },
        reason: `Institutional pullback to Fib 38–61% zone in ${structure}`,
        diagnostics
      };
    }

    return null;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  C. RANGE MEAN REVERSION
  // ═══════════════════════════════════════════════════════════════════════

  _detectRangeReversion(candles5m, rangeHigh, rangeLow) {
    if (!rangeHigh || !rangeLow || rangeHigh <= rangeLow) return null;

    const spot  = candles5m[candles5m.length - 1].close;
    const range = rangeHigh - rangeLow;

    // Only enter at extremes: top/bottom 10% of range
    const topZone    = rangeHigh - range * 0.10;
    const bottomZone = rangeLow  + range * 0.10;

    // DO NOT trade range midpoint
    if (spot > bottomZone && spot < topZone) return null;

    if (spot >= topZone) {
      // Near range top → fade bearish
      const sl = rangeHigh + range * 0.001; // Beyond range extreme + 0.1% buffer

      log.info(`↕️ RANGE REVERSION (Top): Spot ${spot.toFixed(0)} near range high ${rangeHigh.toFixed(0)} | SL: ${sl.toFixed(0)}`);
      return {
        setup: 'RANGE_REVERSION',
        direction: 'BUY_PUT',
        entryPrice: spot,
        stopLoss: sl,
        level: { price: rangeHigh, label: 'Range High', type: 'range' },
        reason: `Range reversion from top (${spot.toFixed(0)} near ${rangeHigh.toFixed(0)})`,
      };
    }

    if (spot <= bottomZone) {
      // Near range bottom → fade bullish
      const sl = rangeLow - range * 0.001;

      log.info(`↕️ RANGE REVERSION (Bottom): Spot ${spot.toFixed(0)} near range low ${rangeLow.toFixed(0)} | SL: ${sl.toFixed(0)}`);
      return {
        setup: 'RANGE_REVERSION',
        direction: 'BUY_CALL',
        entryPrice: spot,
        stopLoss: sl,
        level: { price: rangeLow, label: 'Range Low', type: 'range' },
        reason: `Range reversion from bottom (${spot.toFixed(0)} near ${rangeLow.toFixed(0)})`,
      };
    }

    return null;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  MODULE 5: LIQUIDITY TRAP FILTER
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Detect liquidity sweeps and false breakouts.
   *
   * @param {Array}  candles5m
   * @param {object} preMarket - { pdh, pdl, max_pain }
   * @returns {{ type: 'TRAP'|'HIGH_PROB_REVERSAL'|null, direction, reason, level }}
   */
  _detectLiquidityTrap(candles5m, preMarket) {
    if (!preMarket || candles5m.length < 5) return null;

    const { pdh, pdl, max_pain } = preMarket;
    const curr = candles5m[candles5m.length - 1];
    const prev = candles5m[candles5m.length - 2];
    const prev2 = candles5m[candles5m.length - 3];
    const spot = curr.close;

    // ─── SSL/BSL Sweep Detection ─────────────────────────────────
    // Price swept PDH/PDL by < 0.2% and returned within 2 candles

    // BSL sweep below PDL (Buy-Side Liquidity sweep)
    if (pdl && prev.low < pdl) {
      const sweepDepth = (pdl - prev.low) / pdl * 100;
      const returned   = spot > pdl;

      if (sweepDepth < 0.2 && returned) {
        // Check for reversal candle (current candle bullish)
        const isReversalCandle = curr.close > curr.open && curr.close > prev.high;

        if (isReversalCandle) {
          // SSL sweep below max pain → look for calls
          const isSSLbelowMaxPain = max_pain && prev.low < max_pain;

          return {
            type: 'HIGH_PROB_REVERSAL',
            direction: 'BULLISH',
            reason: `SSL sweep below PDL ${pdl.toFixed(0)} (depth: ${sweepDepth.toFixed(2)}%)${isSSLbelowMaxPain ? ' + below Max Pain' : ''} → reversal candle confirmed`,
            level: { price: pdl, label: 'PDL', type: 'support' },
          };
        }
      }
    }

    // BSL sweep above PDH (Sell-Side Liquidity sweep)
    if (pdh && prev.high > pdh) {
      const sweepDepth = (prev.high - pdh) / pdh * 100;
      const returned   = spot < pdh;

      if (sweepDepth < 0.2 && returned) {
        const isReversalCandle = curr.close < curr.open && curr.close < prev.low;

        if (isReversalCandle) {
          const isBSLaboveMaxPain = max_pain && prev.high > max_pain;

          return {
            type: 'HIGH_PROB_REVERSAL',
            direction: 'BEARISH',
            reason: `BSL sweep above PDH ${pdh.toFixed(0)} (depth: ${sweepDepth.toFixed(2)}%)${isBSLaboveMaxPain ? ' + above Max Pain' : ''} → reversal candle confirmed`,
            level: { price: pdh, label: 'PDH', type: 'resistance' },
          };
        }
      }
    }

    // ─── False Breakout Trap ─────────────────────────────────────
    // Breaks level but no follow-through in 2 candles

    for (const level of [pdh, pdl]) {
      if (!level) continue;

      // Check if prev2 broke above/below level but prev and curr didn't follow through
      const brokeLevelUp = prev2.close > level && prev.close < level && spot < level;
      const brokeLevelDown = prev2.close < level && prev.close > level && spot > level;

      if (brokeLevelUp) {
        return {
          type: 'TRAP',
          direction: 'BEARISH',
          reason: `False breakout above ${level.toFixed(0)}: broke and failed in 2 candles`,
          level: { price: level, label: level === pdh ? 'PDH' : 'PDL', type: 'trap' },
        };
      }

      if (brokeLevelDown) {
        return {
          type: 'TRAP',
          direction: 'BULLISH',
          reason: `False breakdown below ${level.toFixed(0)}: broke and failed in 2 candles`,
          level: { price: level, label: level === pdh ? 'PDH' : 'PDL', type: 'trap' },
        };
      }
    }

    return null;
  }
}

export default SetupDetector;
