/**
 * Smart Money Concepts (SMC) Engine
 * Identifies Market Structure (Swings, BOS, CHoCH), FVGs, Order Blocks, and Liquidity Sweeps.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('SMC');

export class SMCEngine {
  constructor(config = {}) {
    this.swingLength = config.swingLength || 5; // Lookback/forward for swing highs/lows
    this.fvgMinSize = config.fvgMinSize || 5; // Minimum size in points for a valid FVG
    this.atrPeriod = config.atrPeriod || 14;
    
    this.swings = { highs: [], lows: [] };
    this.fvgs = { bullish: [], bearish: [] };
    this.orderBlocks = { bullish: [], bearish: [] };
    this.breakerBlocks = { bullish: [], bearish: [] };
    this.trend = 'NEUTRAL'; // UPTREND, DOWNTREND
    this.lastBOS = null;
    this.lastCHoCH = null;
    this.sweeps = [];
  }

  /**
   * Process an array of historical candles (e.g. 1-minute candles)
   * Rebuilds SMC structures.
   * @param {Array} candles - Array of OHLCV objects ordered oldest to newest
   */
  update(candles) {
    if (!candles || candles.length < this.swingLength * 2 + 1) return this.getState();

    // Reset breaker blocks on every batch rebuild
    this.breakerBlocks = { bullish: [], bearish: [] };

    // 1. Detect Swings
    this._detectSwings(candles);

    // 2. Market Structure (BOS, CHoCH)
    this._analyzeStructure(candles);

    // 3. Fair Value Gaps (FVGs)
    this._detectFVGs(candles);

    // 4. Order Blocks (OBs)
    this._detectOrderBlocks(candles);

    // 5. Liquidity Sweeps
    this._detectSweeps(candles);

    return this.getState();
  }

  _detectSwings(candles) {
    this.swings.highs = [];
    this.swings.lows = [];

    for (let i = this.swingLength; i < candles.length - this.swingLength; i++) {
      let isHigh = true;
      let isLow = true;
      const currentHigh = candles[i].high;
      const currentLow = candles[i].low;

      for (let j = i - this.swingLength; j <= i + this.swingLength; j++) {
        if (i === j) continue;
        if (candles[j].high > currentHigh) isHigh = false;
        if (candles[j].low < currentLow) isLow = false;
      }

      if (isHigh) {
        this.swings.highs.push({ index: i, price: currentHigh, time: candles[i].date });
      }
      if (isLow) {
        this.swings.lows.push({ index: i, price: currentLow, time: candles[i].date });
      }
    }
  }

  _analyzeStructure(candles) {
    // Simplify BOS/CHoCH by looking at recent swings
    if (this.swings.highs.length < 2 || this.swings.lows.length < 2) return;

    let currentTrend = 'NEUTRAL';
    const recentHighs = this.swings.highs.slice(-3);
    const recentLows = this.swings.lows.slice(-3);

    // Initial trend estimation
    if (recentHighs[recentHighs.length-1].price > recentHighs[recentHighs.length-2].price &&
        recentLows[recentLows.length-1].price > recentLows[recentLows.length-2].price) {
      currentTrend = 'UPTREND';
    } else if (recentHighs[recentHighs.length-1].price < recentHighs[recentHighs.length-2].price &&
               recentLows[recentLows.length-1].price < recentLows[recentLows.length-2].price) {
      currentTrend = 'DOWNTREND';
    }

    this.trend = currentTrend;

    // Detect latest BOS and CHoCH from candle closes
    // Walk forward from the last confirmed swing
    // (Simplified logic for intraday)
    const lastCandle = candles[candles.length - 1];
    
    // Check if price broke the last swing high/low
    if (this.trend === 'UPTREND') {
       const lastHigh = recentHighs[recentHighs.length-1];
       if (lastCandle.close > lastHigh.price) {
         this.lastBOS = { type: 'BOS_BULLISH', price: lastHigh.price, time: lastCandle.date };
       }
       // CHoCH is breaking the last swing low
       const lastLow = recentLows[recentLows.length-1];
       if (lastCandle.close < lastLow.price) {
         this.lastCHoCH = { type: 'CHOCH_BEARISH', price: lastLow.price, time: lastCandle.date };
         this.trend = 'DOWNTREND';
       }
    } else if (this.trend === 'DOWNTREND') {
       const lastLow = recentLows[recentLows.length-1];
       if (lastCandle.close < lastLow.price) {
         this.lastBOS = { type: 'BOS_BEARISH', price: lastLow.price, time: lastCandle.date };
       }
       // CHoCH is breaking the last swing high
       const lastHigh = recentHighs[recentHighs.length-1];
       if (lastCandle.close > lastHigh.price) {
         this.lastCHoCH = { type: 'CHOCH_BULLISH', price: lastHigh.price, time: lastCandle.date };
         this.trend = 'UPTREND';
       }
    }
  }

  _getVolAverage(candles, length = 20) {
    if (candles.length < length) return 0;
    let sum = 0;
    for (let i = candles.length - 1; i >= candles.length - length; i--) {
      sum += candles[i].volume || 0;
    }
    return sum / length;
  }

  _detectFVGs(candles) {
    this.fvgs.bullish = [];
    this.fvgs.bearish = [];

    // FVG requires 3 candles.
    const maxAge = 50; 
    const start = Math.max(2, candles.length - maxAge);
    for (let i = start; i < candles.length; i++) {
      const c1 = candles[i - 2];
      const c2 = candles[i - 1];
      const c3 = candles[i];

      // Bullish FVG: c1 high is lower than c3 low
      if (c3.low > c1.high) {
        const gapSize = c3.low - c1.high;
        if (gapSize >= this.fvgMinSize) {
          this.fvgs.bullish.push({
            top: c3.low,
            bottom: c1.high,
            time: c2.date,
            index: i - 1,
            mitigated: false
          });
        }
      }

      // Bearish FVG: c1 low is higher than c3 high
      if (c3.high < c1.low) {
        const gapSize = c1.low - c3.high;
        if (gapSize >= this.fvgMinSize) {
          this.fvgs.bearish.push({
            top: c1.low,
            bottom: c3.high,
            time: c2.date,
            index: i - 1,
            mitigated: false
          });
        }
      }
    }

    // Check mitigation using Consequent Encroachment (50% midpoint close-past)
    this._checkMitigation(candles, this.fvgs.bullish, 'BULLISH');
    this._checkMitigation(candles, this.fvgs.bearish, 'BEARISH');
  }

  _detectOrderBlocks(candles) {
    this.orderBlocks.bullish = [];
    this.orderBlocks.bearish = [];

    // Find bullish OBs: Looking backwards from a Bullish FVG for the last down-close candle
    for (const fvg of this.fvgs.bullish) {
      for (let i = fvg.index - 1; i >= Math.max(0, fvg.index - 10); i--) {
        const c = candles[i];
        if (c.close < c.open) { // Down candle
          this.orderBlocks.bullish.push({
            top: c.high,
            bottom: c.low,
            time: c.date,
            fvgTime: fvg.time,
            mitigated: false,
            index: i
          });
          break;
        }
      }
    }

    // Find bearish OBs: Looking backwards from a Bearish FVG for the last up-close candle
    for (const fvg of this.fvgs.bearish) {
      for (let i = fvg.index - 1; i >= Math.max(0, fvg.index - 10); i--) {
        const c = candles[i];
        if (c.close > c.open) { // Up candle
          this.orderBlocks.bearish.push({
            top: c.high,
            bottom: c.low,
            time: c.date,
            fvgTime: fvg.time,
            mitigated: false,
            index: i
          });
          break;
        }
      }
    }

    // Check OB mitigation and Breaker Block conversion
    this.orderBlocks.bullish.forEach(ob => {
      for (let j = ob.index + 1; j < candles.length; j++) {
        const c = candles[j];
        if (c.low < ob.bottom) {
          ob.mitigated = true;
          // Flip to Bearish Breaker Block
          this.breakerBlocks.bearish.push({
            top: ob.top,
            bottom: ob.bottom,
            time: ob.time,
            brokenAt: c.date,
            mitigated: false,
            index: j
          });
          break;
        }
      }
    });

    this.orderBlocks.bearish.forEach(ob => {
      for (let j = ob.index + 1; j < candles.length; j++) {
        const c = candles[j];
        if (c.high > ob.top) {
          ob.mitigated = true;
          // Flip to Bullish Breaker Block
          this.breakerBlocks.bullish.push({
            top: ob.top,
            bottom: ob.bottom,
            time: ob.time,
            brokenAt: c.date,
            mitigated: false,
            index: j
          });
          break;
        }
      }
    });

    // Check Breaker Block mitigation
    this.breakerBlocks.bullish.forEach(b => {
      for (let j = b.index + 1; j < candles.length; j++) {
        const c = candles[j];
        if (c.low < b.bottom) {
          b.mitigated = true;
          break;
        }
      }
    });

    this.breakerBlocks.bearish.forEach(b => {
      for (let j = b.index + 1; j < candles.length; j++) {
        const c = candles[j];
        if (c.high > b.top) {
          b.mitigated = true;
          break;
        }
      }
    });
  }

  _detectSweeps(candles) {
    this.sweeps = [];
    if (candles.length < 20) return;
    const lastCandle = candles[candles.length - 1];

    // Volume Confirmation: sweep candle volume must be >= 1.5x of 20-bar average
    const avgVol = this._getVolAverage(candles, 20);
    const volumeConfirmed = avgVol > 0 ? (lastCandle.volume >= avgVol * 1.5) : true;
    if (!volumeConfirmed) return;

    const recentHighs = this.swings.highs.slice(-5);
    const recentLows = this.swings.lows.slice(-5);

    // Bullish Sweep: Price wicks below a previous swing low and rejects (closes above)
    for (const low of recentLows) {
      if (lastCandle.low < low.price && lastCandle.close > low.price) {
        this.sweeps.push({ type: 'BULL', sweptLevel: low.price, time: lastCandle.date });
      }
    }

    // Bearish Sweep: Price wicks above a previous swing high and rejects (closes below)
    for (const high of recentHighs) {
      if (lastCandle.high > high.price && lastCandle.close < high.price) {
        this.sweeps.push({ type: 'BEAR', sweptLevel: high.price, time: lastCandle.date });
      }
    }
  }

  _checkMitigation(candles, zones, type) {
    const maxAge = 100;
    for (const zone of zones) {
      if (zone.mitigated) continue;
      const start = Math.max(zone.index + 1, candles.length - maxAge);
      for (let i = start; i < candles.length; i++) {
        const c = candles[i];
        if (type === 'BULLISH') {
          const midpoint = (zone.top + zone.bottom) / 2;
          if (c.close < midpoint) {
            zone.mitigated = true;
            break;
          }
        }
        if (type === 'BEARISH') {
          const midpoint = (zone.top + zone.bottom) / 2;
          if (c.close > midpoint) {
            zone.mitigated = true;
            break;
          }
        }
      }
    }
  }

  getState() {
    // Return unmitigated zones, breaker blocks, and structure
    return {
      trend: this.trend,
      lastBOS: this.lastBOS,
      lastCHoCH: this.lastCHoCH,
      sweeps: this.sweeps,
      fvgs: {
        bullish: this.fvgs.bullish.filter(f => !f.mitigated),
        bearish: this.fvgs.bearish.filter(f => !f.mitigated)
      },
      orderBlocks: {
        bullish: this.orderBlocks.bullish.filter(ob => !ob.mitigated),
        bearish: this.orderBlocks.bearish.filter(ob => !ob.mitigated)
      },
      breakerBlocks: {
        bullish: this.breakerBlocks.bullish.filter(b => !b.mitigated),
        bearish: this.breakerBlocks.bearish.filter(b => !b.mitigated)
      }
    };
  }
}

/**
 * Spot-to-nearest-unmitigated-zone distance, expressed as a percentage of spot.
 * 0 if the spot sits inside any FVG/OB band, 0 if the state has no zones.
 * Used by the Q-learning agent's `smcDistPct` state feature.
 */
export function smcDistPct(spot, state) {
  if (!spot || !state) return 0;
  const zones = [
    ...(state.fvgs?.bullish || []),
    ...(state.fvgs?.bearish || []),
    ...(state.orderBlocks?.bullish || []),
    ...(state.orderBlocks?.bearish || [])
  ];
  if (zones.length === 0) return 0;
  let minDistPct = Infinity;
  for (const z of zones) {
    if (z.top == null || z.bottom == null) continue;
    let dist;
    if (spot >= z.bottom && spot <= z.top) dist = 0;
    else if (spot < z.bottom) dist = z.bottom - spot;
    else dist = spot - z.top;
    const pct = (dist / spot) * 100;
    if (pct < minDistPct) minDistPct = pct;
  }
  return minDistPct === Infinity ? 0 : minDistPct;
}

export default SMCEngine;
