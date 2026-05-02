export class VWAPEngine {
  constructor() {
    this.reset();
  }

  reset() {
    this.cumulativePV = 0;
    this.cumulativePV2 = 0;
    this.cumulativeVolume = 0;
    this.lastDay = -1;
    this.lastResult = null;
  }

  /**
   * Incremental update for backtesting.
   * @param {Object} c - Candle
   */
  update(c) {
    const d = (c.date instanceof Date) ? c.date : new Date(c.date);
    const day = d.getUTCDate();

    // Daily reset
    if (day !== this.lastDay) {
      this.reset();
      this.lastDay = day;
    }

    const tp = (c.high + c.low + c.close) / 3;
    const vol = c.volume || 1;

    this.cumulativePV += tp * vol;
    this.cumulativePV2 += (tp * tp) * vol;
    this.cumulativeVolume += vol;

    const vwap = this.cumulativePV / this.cumulativeVolume;
    const variance = Math.max(0, (this.cumulativePV2 / this.cumulativeVolume) - (vwap * vwap));
    const sd = Math.sqrt(variance);

    this.lastResult = {
      vwap,
      sd,
      bands: {
        upper1: vwap + sd,
        lower1: vwap - sd,
        upper2: vwap + 2 * sd,
        lower2: vwap - 2 * sd,
        upper3: vwap + 3 * sd,
        lower3: vwap - 3 * sd
      }
    };

    return this.lastResult;
  }

  /**
   * Static method for one-off calculations (legacy).
   */
  static calculate(candles) {
    if (!candles || candles.length === 0) return null;
    const engine = new VWAPEngine();
    let result = null;
    
    // Find day boundary
    const lastDay = new Date(candles[candles.length - 1].date).getUTCDate();
    let startIdx = 0;
    for (let i = candles.length - 1; i >= 0; i--) {
      if (new Date(candles[i].date).getUTCDate() !== lastDay) {
        startIdx = i + 1;
        break;
      }
    }

    for (let i = startIdx; i < candles.length; i++) {
      result = engine.update(candles[i]);
    }
    return result;
  }
}

export default VWAPEngine;
