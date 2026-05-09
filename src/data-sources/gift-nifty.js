/**
 * GIFT Nifty Tracker — overnight FII positioning leading indicator.
 *
 * GIFT Nifty futures (NSEIX) trade ~21h/day; provide overnight bias for Nifty cash open.
 * Bias derived from: basis vs spot, intraday change vs prev close.
 */

import { createLogger } from '../utils/logger.js';
import { parseCsv } from '../core/instrument-cache.js';

const log = createLogger('GiftNifty');

export class GiftNiftyTracker {
  /**
   * @param {object} kiteClient - exposes getInstrumentsCsv(exchange) and getLTP([token])
   */
  constructor(kiteClient) {
    this.kite = kiteClient;
    this.cache = {
      last: null,
      prevClose: null,
      change: null,
      basis: null,
      ts: null,
      bias: 'NEUTRAL',
    };
    this.giftToken = null;
    this._resolving = null;
  }

  /** Resolve nearest-expiry GIFTNIFTY contract token. Cached after first resolve. */
  async resolveToken() {
    if (this.giftToken) return this.giftToken;
    if (this._resolving) return this._resolving;

    this._resolving = (async () => {
      try {
        const csv = await this.kite.getInstrumentsCsv('NSEIX');
        const instruments = parseCsv(csv);
        const gifts = instruments
          .filter((i) => (i.tradingsymbol || '').startsWith('GIFTNIFTY'))
          .filter((i) => i.expiry) // skip non-expiring rows
          .sort((a, b) => new Date(a.expiry) - new Date(b.expiry));
        const nearest = gifts[0];
        if (nearest) {
          this.giftToken = Number(nearest.instrument_token);
          log.info('Resolved GIFT Nifty token', {
            symbol: nearest.tradingsymbol,
            expiry: nearest.expiry,
            token: this.giftToken,
          });
        } else {
          log.warn('No GIFTNIFTY instruments found on NSEIX');
        }
        return this.giftToken;
      } catch (e) {
        log.warn('GIFT token resolve failed', { error: e.message });
        return null;
      } finally {
        this._resolving = null;
      }
    })();

    return this._resolving;
  }

  /** Fetch latest LTP and update cache. Pass current Nifty spot for basis calc. */
  async fetchLatest(spotPrice = null) {
    try {
      const token = await this.resolveToken();
      if (!token) return this.cache;

      const ltp = await this.kite.getLTP([token]);
      const node = ltp?.[token] ?? ltp?.[String(token)];
      const last = node?.last_price;
      if (last == null) return this.cache;

      const basis = spotPrice != null ? +(last - spotPrice).toFixed(2) : null;
      const change = this.cache.prevClose != null ? +(last - this.cache.prevClose).toFixed(2) : null;
      const bias = this._computeBias(basis, change);

      this.cache = {
        last,
        prevClose: this.cache.prevClose ?? last,
        change,
        basis,
        ts: Date.now(),
        bias,
      };
      return this.cache;
    } catch (e) {
      log.warn('GIFT fetch failed', { error: e.message });
      return this.cache;
    }
  }

  _computeBias(basis, change) {
    if (basis == null) return 'NEUTRAL';
    const ch = change ?? 0;
    if (basis > 30 && ch > 0) return 'STRONG_BULL';
    if (basis > 10) return 'BULL';
    if (basis < -30 && ch < 0) return 'STRONG_BEAR';
    if (basis < -10) return 'BEAR';
    return 'NEUTRAL';
  }

  /** Set previous-day close (call once per day after EOD or on first market-data init). */
  setPrevClose(close) {
    if (close != null) this.cache.prevClose = close;
  }

  getSnapshot() {
    return { ...this.cache };
  }
}

export default GiftNiftyTracker;
