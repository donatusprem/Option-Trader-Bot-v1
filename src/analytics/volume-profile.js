/**
 * Dynamic Volume Profile Engine
 * 
 * Calculates POC (Point of Control) and Value Area (VA) 
 * for the current session to identify institutional liquidity.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('VolumeProfile');

export class VolumeProfileEngine {
  constructor(tickSize = 0.5) {
    this.tickSize = tickSize;
    this.profile = new Map(); // Price -> Volume
    this.totalVolume = 0;
    this.poc = null;
    this.vaHigh = null;
    this.vaLow = null;
    this.dirty = false;
  }

  /**
   * Update profile with a new candle or tick
   * @param {number} price 
   * @param {number} volume 
   */
  update(price, volume) {
    if (!price || !volume) return;

    // Normalize price to tick size buckets
    const bucket = Math.round(price / this.tickSize) * this.tickSize;
    const currentVol = this.profile.get(bucket) || 0;
    this.profile.set(bucket, currentVol + volume);
    this.totalVolume += volume;
    this.dirty = true;
  }

  /**
   * Volume-weighted update from a full candle. Uses typical price (H+L+C)/3.
   * Skips zero-volume bars — running on volumeless data (spot NIFTY) makes
   * the profile degenerate to a TWAP histogram.
   */
  addCandle(candle) {
    if (!candle) return;
    const vol = candle.volume;
    if (!vol || vol <= 0) return;
    const tp = (candle.high + candle.low + candle.close) / 3;
    this.update(tp, vol);
  }

  _calculateLevels() {
    if (this.profile.size === 0) return;

    let maxVol = 0;
    let pocPrice = null;

    // 1. Find POC
    for (const [price, vol] of this.profile.entries()) {
      if (vol > maxVol) {
        maxVol = vol;
        pocPrice = price;
      }
    }
    this.poc = pocPrice;

    // 2. Find Value Area (70% of volume)
    const sortedPrices = Array.from(this.profile.keys()).sort((a, b) => a - b);
    const targetVA = this.totalVolume * 0.70;
    
    // Find POC index in sorted array
    const pocIdx = sortedPrices.indexOf(this.poc);
    let lowIdx = pocIdx;
    let highIdx = pocIdx;
    let vaVolume = maxVol;

    // Expand from POC until we hit 70% volume
    while (vaVolume < targetVA && (lowIdx > 0 || highIdx < sortedPrices.length - 1)) {
      const volBelow = lowIdx > 0 ? (this.profile.get(sortedPrices[lowIdx - 1]) || 0) : 0;
      const volAbove = highIdx < sortedPrices.length - 1 ? (this.profile.get(sortedPrices[highIdx + 1]) || 0) : 0;

      if (volAbove >= volBelow && highIdx < sortedPrices.length - 1) {
        highIdx++;
        vaVolume += volAbove;
      } else if (lowIdx > 0) {
        lowIdx--;
        vaVolume += volBelow;
      } else {
        break; 
      }
    }

    this.vaLow = sortedPrices[lowIdx];
    this.vaHigh = sortedPrices[highIdx];
    this.dirty = false;
  }

  getLevels(currentPrice) {
    if (this.dirty) this._calculateLevels();
    return {
      poc: this.poc,
      vaHigh: this.vaHigh,
      vaLow: this.vaLow,
      totalVolume: this.totalVolume,
      sentiment: this._getSentiment(currentPrice),
    };
  }

  _getSentiment(currentPrice) {
    if (!this.poc || !currentPrice) return 'NEUTRAL';
    if (currentPrice > this.vaHigh) return 'EXTREME_BULLISH';
    if (currentPrice < this.vaLow) return 'EXTREME_BEARISH';
    if (currentPrice > this.poc) return 'BULLISH_BIAS';
    if (currentPrice < this.poc) return 'BEARISH_BIAS';
    return 'NEUTRAL';
  }

  reset() {
    this.profile.clear();
    this.totalVolume = 0;
    this.poc = null;
    this.vaHigh = null;
    this.vaLow = null;
    this.dirty = false;
  }
}

export default VolumeProfileEngine;
