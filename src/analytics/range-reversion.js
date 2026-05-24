/**
 * Range-Reversion strategy (Path B — regime-routed ensemble, RANGE leg).
 *
 * Buy-side fade for the RANGE regime: when price sits at a range edge AND RSI
 * confirms exhaustion, buy the option that profits from a reversion to mid-band.
 *   - near range LOW  + RSI oversold   → BUY_CALL (expect bounce up to mid)
 *   - near range HIGH + RSI overbought → BUY_PUT  (expect drop down to mid)
 *
 * Pure function — no I/O, no state. Returns a recommendation object the engine
 * turns into a trade, or null when there's no edge. Target = mid of the range
 * (mean reversion), stop = just beyond the violated edge. An R:R floor rejects
 * setups whose reward/risk is too thin.
 *
 * Fits the existing BUY-only execution + exit engine: the caller derives premium
 * SL/target from these spot levels via option delta, exactly like the bypass path.
 */

import { TechnicalIndicators } from './indicators.js';

export const RANGE_REVERSION_DEFAULTS = {
  lookback: 20,        // bars defining the range (rolling high/low)
  edgePct: 0.20,       // within this fraction of the band counts as "at the edge"
  rsiPeriod: 14,
  rsiOversold: 35,     // long-fade trigger
  rsiOverbought: 65,   // short-fade trigger
  minBandPct: 0.004,   // band must be ≥0.4% of spot to be a real, tradable range
  bufferPct: 0.0015,   // stop placed this fraction of spot beyond the edge
  minRR: 1.0,          // reject setups with reward/risk below this
  targetReach: 0.5     // 0 = mid-band, 1 = opposite edge. >0 overshoots mid to
                       // grow win size and fix the win/loss asymmetry (B2).
  // Execution knobs (read by the engine, not this pure module): maxLots, maxPremiumLossPct.
};

/**
 * @param {Array<{high:number,low:number,close:number}>} m5  recent 5-min candles (oldest→newest)
 * @param {number} spot  current price
 * @param {object} [opts]  overrides for RANGE_REVERSION_DEFAULTS
 * @returns {null|{direction,optionType,stopLossIndex,targetIndex,rsi,rangeHigh,rangeLow,mid,rr,reason}}
 */
export function evaluateRangeReversion(m5, spot, opts = {}) {
  const cfg = { ...RANGE_REVERSION_DEFAULTS, ...opts };

  if (!Array.isArray(m5) || m5.length < cfg.lookback + cfg.rsiPeriod + 1) return null;
  if (!Number.isFinite(spot) || spot <= 0) return null;

  const window = m5.slice(-cfg.lookback);
  const highs = window.map(c => c.high);
  const lows = window.map(c => c.low);
  if (highs.some(v => !Number.isFinite(v)) || lows.some(v => !Number.isFinite(v))) return null;

  const rangeHigh = Math.max(...highs);
  const rangeLow = Math.min(...lows);
  const band = rangeHigh - rangeLow;
  if (!(band > 0) || band < spot * cfg.minBandPct) return null; // no real range to fade

  const mid = (rangeHigh + rangeLow) / 2;

  const rsi = TechnicalIndicators.RSI(m5.map(c => c.close), cfg.rsiPeriod);
  if (rsi == null || !Number.isFinite(rsi)) return null;

  const buffer = spot * cfg.bufferPct;
  const nearLow = spot <= rangeLow + cfg.edgePct * band;
  const nearHigh = spot >= rangeHigh - cfg.edgePct * band;

  if (nearLow && rsi <= cfg.rsiOversold) {
    const stopLossIndex = rangeLow - buffer;
    const targetIndex = mid;
    const reward = targetIndex - spot;
    const risk = spot - stopLossIndex;
    if (risk <= 0 || reward <= 0 || reward / risk < cfg.minRR) return null;
    return {
      direction: 'BUY_CALL', optionType: 'CE',
      stopLossIndex, targetIndex, rsi, rangeHigh, rangeLow, mid,
      rr: +(reward / risk).toFixed(2),
      reason: `RANGE_FADE_LONG rsi=${rsi.toFixed(0)} @low`
    };
  }

  if (nearHigh && rsi >= cfg.rsiOverbought) {
    const stopLossIndex = rangeHigh + buffer;
    const targetIndex = mid;
    const reward = spot - targetIndex;
    const risk = stopLossIndex - spot;
    if (risk <= 0 || reward <= 0 || reward / risk < cfg.minRR) return null;
    return {
      direction: 'BUY_PUT', optionType: 'PE',
      stopLossIndex, targetIndex, rsi, rangeHigh, rangeLow, mid,
      rr: +(reward / risk).toFixed(2),
      reason: `RANGE_FADE_SHORT rsi=${rsi.toFixed(0)} @high`
    };
  }

  return null;
}
