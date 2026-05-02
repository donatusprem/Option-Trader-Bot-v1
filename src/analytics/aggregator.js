/**
 * Stateful Timeframe Aggregator — processes 1m candles incrementally.
 * Optimized for O(N) backtests to avoid O(N^2) array slicing.
 */
export class TimeframeAggregator {
  /**
   * @param {number} factor  — resample factor (e.g. 5 for 5-min, 15 for 15-min)
   * @param {number} openMinutes — market open in minutes from midnight (default 09:15 = 555)
   */
  constructor(factor, openMinutes = 555) {
    this.factor = factor;
    this.openMinutes = openMinutes;
    this.current = null;
    this.history = [];
    this.lastBucketIdx = -1;
    this.lastDay = -1;
  }

  /**
   * Update with a new 1-minute candle.
   * @param {Object} c — 1m candle {date, open, high, low, close, volume}
   * @returns {Object|null} — the current (in-progress) aggregated candle
   */
  update(c) {
    const d = c.date instanceof Date ? c.date : new Date(c.date);
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    const day = d.getUTCDate();
    const offset = minutes - this.openMinutes;

    if (offset < 0) return null; // Pre-market

    const bucketIdx = Math.floor(offset / this.factor);

    // New bucket or new day?
    if (bucketIdx !== this.lastBucketIdx || day !== this.lastDay) {
      // Finalize old candle if it exists
      if (this.current) {
        this.history.push({ ...this.current });
      }

      // Start new candle
      this.current = {
        date: c.date,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume || 0,
        isClosed: false
      };
      this.lastBucketIdx = bucketIdx;
      this.lastDay = day;
    } else {
      // Update existing candle
      this.current.high = Math.max(this.current.high, c.high);
      this.current.low = Math.min(this.current.low, c.low);
      this.current.close = c.close;
      this.current.volume += (c.volume || 0);
    }

    return this.current;
  }

  getHistory() {
    return this.history.concat(this.current ? [this.current] : []);
  }

  /**
   * Returns only closed candles.
   */
  getClosed() {
    return this.history;
  }
}

export default TimeframeAggregator;
