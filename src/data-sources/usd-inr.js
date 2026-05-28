/**
 * USD/INR Spot Tracker — INR weakness leads FII selling.
 * Polls Yahoo Finance every 5 min; classifies intraday move into INR_STRONG / INR_WEAK / FLAT.
 */

import { fetchWithRetry } from './http-client.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('UsdInr');
const URL = 'https://query1.finance.yahoo.com/v7/finance/quote?symbols=USDINR=X';

export class UsdInrTracker {
  constructor({ url = URL, fetcher = fetchWithRetry } = {}) {
    this._url = url;
    this._fetch = fetcher;
    this.cache = { last: null, prevClose: null, change: null, intradayTrend: 'FLAT', ts: null };
  }

  async fetchLatest() {
    try {
      try {
        const data = await this._fetch(this._url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
        const q = data?.quoteResponse?.result?.[0];
        if (q && q.regularMarketPrice != null && q.regularMarketPreviousClose != null) {
          const last = q.regularMarketPrice;
          const prevClose = q.regularMarketPreviousClose;
          const change = +(last - prevClose).toFixed(4);
          const intradayTrend = this._classify(change);
          this.cache = { last, prevClose, change, intradayTrend, ts: Date.now() };
          return this.cache;
        }
      } catch (err) {
        log.debug('Yahoo Finance USD/INR failed, trying fallback er-api...', { error: err.message });
      }

      // Free reliable fallback
      const fbData = await this._fetch('https://open.er-api.com/v6/latest/USD');
      const inrRate = fbData?.rates?.INR;
      if (inrRate) {
        const last = inrRate;
        const prevClose = this.cache.prevClose || last;
        const change = +(last - prevClose).toFixed(4);
        const intradayTrend = this._classify(change);
        this.cache = { last, prevClose, change, intradayTrend, ts: Date.now() };
      }
    } catch (e) {
      log.warn('USD/INR fetch failed', { error: e.message });
    }
    return this.cache;
  }

  _classify(change) {
    if (change > 0.05) return 'INR_WEAK';   // USD up vs INR
    if (change < -0.05) return 'INR_STRONG'; // USD down vs INR
    return 'FLAT';
  }

  getSnapshot() {
    return { ...this.cache };
  }
}

export default UsdInrTracker;
