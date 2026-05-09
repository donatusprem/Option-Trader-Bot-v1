/**
 * Oil + Gold Tracker — risk-off detector via Brent crude (BZ=F) + Gold futures (GC=F).
 * Polls Yahoo Finance every 10 min.
 */

import { fetchWithRetry } from './http-client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('OilGold');
const URL = 'https://query1.finance.yahoo.com/v7/finance/quote?symbols=BZ=F,GC=F';

export class OilGoldTracker {
  constructor({ url = URL, fetcher = fetchWithRetry } = {}) {
    this._url = url;
    this._fetch = fetcher;
    this.cache = {
      brent: null,
      gold: null,
      brentChange: null,
      goldChange: null,
      riskOff: false,
      ts: null,
    };
  }

  async fetchLatest() {
    try {
      const data = await this._fetch(this._url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      const results = data?.quoteResponse?.result || [];
      const brent = results.find((r) => r.symbol === 'BZ=F');
      const gold = results.find((r) => r.symbol === 'GC=F');
      if (!brent || !gold) return this.cache;

      const bChg = this._pctChange(brent);
      const gChg = this._pctChange(gold);
      if (bChg == null || gChg == null) return this.cache;

      // Risk-off: gold up sharply + oil moving (geopolitical OR demand shock)
      const riskOff = gChg > 0.5 && (bChg > 1.5 || bChg < -1.5);

      this.cache = {
        brent: brent.regularMarketPrice,
        gold: gold.regularMarketPrice,
        brentChange: bChg,
        goldChange: gChg,
        riskOff,
        ts: Date.now(),
      };
    } catch (e) {
      log.warn('Oil/Gold fetch failed', { error: e.message });
    }
    return this.cache;
  }

  _pctChange(q) {
    if (q?.regularMarketPrice == null || q?.regularMarketPreviousClose == null) return null;
    const prev = q.regularMarketPreviousClose;
    if (prev === 0) return null;
    return +(((q.regularMarketPrice - prev) / prev) * 100).toFixed(2);
  }

  getSnapshot() {
    return { ...this.cache };
  }
}

export default OilGoldTracker;
