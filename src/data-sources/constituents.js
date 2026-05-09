/**
 * Constituent Breadth — weighted advance/decline + POC-based bias for top-20 Nifty 50 stocks.
 *
 * Per-stock VolumeProfile is computed from delta-volume ticks. Direction = LTP vs VAH/VAL.
 * Aggregated `breadthScore` ∈ [-1, +1] (weight-summed direction signal).
 */

import VolumeProfileEngine from '../analytics/volume-profile.js';
import constituentsCfg from '../../config/nifty-constituents.json' with { type: 'json' };
import { createLogger } from '../utils/logger.js';

const log = createLogger('Constituents');

export class ConstituentBreadth {
  /**
   * @param {object} kite        - KiteClient (unused for now; reserved for OHLC backfill)
   * @param {object} marketData  - MarketDataEngine (unused; constituent LTPs tracked internally)
   */
  constructor(kite, marketData) {
    this.kite = kite;
    this.marketData = marketData;
    this.profiles = new Map();   // symbol → VolumeProfileEngine
    this.lastVolume = new Map(); // token → cumulative volume_traded (for delta calc)
    this.latestLtp = new Map();  // symbol → latest LTP
    this.tokenToSymbol = new Map();

    for (const s of constituentsCfg.stocks) {
      this.profiles.set(s.symbol, new VolumeProfileEngine(0.05));
      if (s.token) this.tokenToSymbol.set(Number(s.token), s.symbol);
    }
    this.snapshot = { netBuy: 0, netSell: 0, advDecline: 0, breadthScore: 0, ts: null };
  }

  /** Subscribe constituent tokens on the ticker. Skips null tokens. */
  subscribe(ticker) {
    const tokens = constituentsCfg.stocks.map((s) => s.token).filter(Boolean).map(Number);
    if (tokens.length === 0) {
      log.warn('No constituent tokens configured — skipping subscription');
      return;
    }
    ticker.subscribe(tokens);
    log.info(`Subscribed ${tokens.length} constituent tokens`);
  }

  /**
   * Process a single tick: update VP (delta volume) + latest LTP.
   * @param {object} tick - { instrument_token, last_price, volume_traded }
   */
  onTick(tick) {
    const symbol = this.tokenToSymbol.get(Number(tick.instrument_token));
    if (!symbol) return;

    const profile = this.profiles.get(symbol);
    if (!profile) return;

    // Delta volume (kite ticks emit cumulative day volume)
    const cur = tick.volume_traded || 0;
    const prev = this.lastVolume.get(tick.instrument_token) || 0;
    const delta = cur > prev ? cur - prev : 0;
    this.lastVolume.set(tick.instrument_token, cur);

    if (tick.last_price) {
      this.latestLtp.set(symbol, tick.last_price);
      if (delta > 0) profile.update(tick.last_price, delta);
    }
  }

  /** Compute weighted breadth across all constituents. Idempotent. */
  computeBreadth() {
    let netBuy = 0;
    let netSell = 0;
    let advDecline = 0;
    let weightedScore = 0;

    for (const s of constituentsCfg.stocks) {
      const profile = this.profiles.get(s.symbol);
      const ltp = this.latestLtp.get(s.symbol);
      if (!profile || ltp == null) continue;

      const lvls = profile.getLevels(ltp);
      if (lvls.poc == null) continue;

      // Direction: above VAH → bullish, below VAL → bearish, else neutral
      const dir = ltp > lvls.vaHigh ? 1 : ltp < lvls.vaLow ? -1 : 0;

      if (dir > 0) {
        netBuy += s.weight;
        advDecline += 1;
      } else if (dir < 0) {
        netSell += s.weight;
        advDecline -= 1;
      }
      weightedScore += dir * s.weight;
    }

    this.snapshot = {
      netBuy: +netBuy.toFixed(3),
      netSell: +netSell.toFixed(3),
      advDecline,
      breadthScore: +weightedScore.toFixed(3),
      ts: Date.now(),
    };
    return this.snapshot;
  }

  getSnapshot() {
    return { ...this.snapshot };
  }
}

export default ConstituentBreadth;
