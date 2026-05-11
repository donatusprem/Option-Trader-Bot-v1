/**
 * GIFT Nifty Tracker — overnight FII positioning leading indicator.
 *
 * GIFT Nifty futures (NSEIX) trade ~21h/day; provide overnight bias for Nifty cash open.
 * Bias derived from: basis vs spot, intraday change vs prev close.
 *
 * Phase 5 (#GIFT-PREVCLOSE): seedPrevClose() pulls yesterday's daily candle from
 * Kite historical and persists to data_bank/gift-prevclose.json. fetchLatest()
 * auto-rolls the seed at IST midnight so multi-day live runs don't drift.
 */

import { createLogger } from '../utils/logger.js';
import { parseCsv } from '../core/instrument-cache.js';
import { nowIST, formatDate } from '../utils/date-utils.js';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const log = createLogger('GiftNifty');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PERSIST_PATH = path.resolve(__dirname, '../../data_bank/gift-prevclose.json');

export class GiftNiftyTracker {
  /**
   * @param {object} kiteClient - exposes getInstrumentsCsv, getLTP, getHistoricalData
   * @param {object} [opts]
   * @param {string} [opts.persistPath] - override disk path (testing)
   */
  constructor(kiteClient, opts = {}) {
    this.kite = kiteClient;
    this.persistPath = opts.persistPath || DEFAULT_PERSIST_PATH;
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
    this._prevCloseSource = null; // 'history' | 'disk' | 'self-seed' | null
    this._lastSeedDate = null; // YYYY-MM-DD of last successful seed (IST)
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

  /**
   * Seed prevClose from yesterday's daily candle. Daily-ops job — call once at
   * bot start, and again at IST midnight rollover (auto-handled by fetchLatest).
   * Disk-persisted for restart resilience.
   *
   * @param {object} [opts]
   * @param {number} [opts.daysBack=7] - history lookback window (covers weekends/holidays)
   * @returns {Promise<{source: ('history'|'disk'|null), value: (number|null)}>}
   */
  async seedPrevClose(opts = {}) {
    const daysBack = opts.daysBack ?? 7;
    const today = formatDate(nowIST());

    // Try Kite historical first (authoritative)
    try {
      const token = await this.resolveToken();
      if (token && typeof this.kite.getHistoricalData === 'function') {
        const to = today;
        const from = formatDate(new Date(nowIST().getTime() - daysBack * 86400000));
        const res = await this.kite.getHistoricalData(token, 'day', from, to);
        const candles = Array.isArray(res?.candles) ? res.candles : Array.isArray(res) ? res : [];
        const usable = candles
          .map((c) => {
            // Kite returns [date, open, high, low, close, volume] arrays
            if (Array.isArray(c)) return { date: c[0], close: c[4] };
            return { date: c.date, close: c.close };
          })
          .filter((c) => c.close != null && formatDate(new Date(c.date)) < today)
          .sort((a, b) => new Date(a.date) - new Date(b.date));
        const last = usable[usable.length - 1];
        if (last && Number.isFinite(last.close)) {
          this.setPrevClose(last.close);
          this._prevCloseSource = 'history';
          this._lastSeedDate = today;
          this._persist(last.close, formatDate(new Date(last.date)));
          log.info('GIFT prevClose seeded from history', { close: last.close, asOf: last.date });
          return { source: 'history', value: last.close };
        }
        log.warn('GIFT historical returned no usable prior candle', { from, to, candles: candles.length });
      }
    } catch (e) {
      log.warn('GIFT seedPrevClose history fetch failed', { error: e.message });
    }

    // Disk fallback
    const persisted = this._loadPersisted();
    if (persisted && Number.isFinite(persisted.close)) {
      this.setPrevClose(persisted.close);
      this._prevCloseSource = 'disk';
      this._lastSeedDate = today;
      log.info('GIFT prevClose seeded from disk fallback', persisted);
      return { source: 'disk', value: persisted.close };
    }

    log.warn('GIFT prevClose seed failed — no history, no disk fallback. fetchLatest will self-seed from first tick.');
    return { source: null, value: null };
  }

  /** Fetch latest LTP and update cache. Pass current Nifty spot for basis calc. */
  async fetchLatest(spotPrice = null) {
    try {
      const token = await this.resolveToken();
      if (!token) return this.cache;

      // Daily rollover: if IST date advanced since last seed, re-seed silently
      const today = formatDate(nowIST());
      if (this._lastSeedDate && this._lastSeedDate !== today) {
        await this.seedPrevClose().catch(() => {});
      }

      const ltp = await this.kite.getLTP([token]);
      const node = ltp?.[token] ?? ltp?.[String(token)];
      const last = node?.last_price;
      if (last == null) return this.cache;

      const basis = spotPrice != null ? +(last - spotPrice).toFixed(2) : null;
      const change = this.cache.prevClose != null ? +(last - this.cache.prevClose).toFixed(2) : null;
      const bias = this._computeBias(basis, change);

      // Self-seed only as last resort if seedPrevClose was never called or failed
      let prevClose = this.cache.prevClose;
      if (prevClose == null) {
        prevClose = last;
        this._prevCloseSource = 'self-seed';
      }

      this.cache = {
        last,
        prevClose,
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
    return { ...this.cache, prevCloseSource: this._prevCloseSource };
  }

  // ─── Disk persistence helpers ───────────────────────────────────────

  _persist(close, asOf) {
    try {
      const dir = path.dirname(this.persistPath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      writeFileSync(
        this.persistPath,
        JSON.stringify({ close, asOf, ts: Date.now() }, null, 2)
      );
    } catch (e) {
      log.warn('GIFT prevClose persist failed', { error: e.message, path: this.persistPath });
    }
  }

  _loadPersisted() {
    try {
      if (!existsSync(this.persistPath)) return null;
      const raw = readFileSync(this.persistPath, 'utf8');
      const data = JSON.parse(raw);
      if (data && Number.isFinite(data.close)) return data;
      return null;
    } catch (e) {
      log.warn('GIFT prevClose load failed', { error: e.message });
      return null;
    }
  }
}

export default GiftNiftyTracker;
