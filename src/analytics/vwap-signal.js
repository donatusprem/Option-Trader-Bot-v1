/**
 * VWAP Signal Evaluator — Trend Hold Strategy
 *
 * How it works (matches real VWAP trading):
 *   - Price holding ABOVE session VWAP + EMA slope rising  → BUY_CALL
 *   - Price holding BELOW session VWAP + EMA slope falling → BUY_PUT
 *   - Stop: VWAP - buffer (CALL) / VWAP + buffer (PUT)  — if price loses VWAP, trade invalid
 *   - Target: ±targetSD band
 *   - Skip first 30 min (SD too small, VWAP not meaningful)
 *   - Skip if already overextended (> maxSD from VWAP) — bad R:R
 *
 * Probe source: VWAP-loss in TREND_DOWN = 53-55% win, +0.015→+0.026% (11y 2015-2026)
 */

const DEFAULT_OPTS = {
  holdBars: 3,          // consecutive 5m bars on same side of VWAP before entry
  targetSD: 1.0,        // target at VWAP ± N * SD
  stopBuffer: 0.1,      // stop at VWAP ∓ N * SD (small buffer below/above VWAP)
  maxSD: 1.2,           // don't enter if price already > N*SD from VWAP (overextended)
  minSD: 8,             // minimum SD in index pts before VWAP is meaningful (~30 min into session)
  emaSlope: true,       // require EMA slope in trade direction
  emaSlowPeriod: 21,    // EMA period (21 bars = ~2hr on 5m; responsive but not noisy)
  minRR: 0.8,           // minimum reward:risk ratio required
};

function computeEMA(closes, period) {
  if (closes.length === 0) return [];
  const k = 2 / (period + 1);
  const out = new Array(closes.length);
  out[0] = closes[0];
  for (let i = 1; i < closes.length; i++) {
    out[i] = closes[i] * k + out[i - 1] * (1 - k);
  }
  return out;
}

/**
 * Evaluate whether current bar presents a valid VWAP hold entry.
 *
 * @param {Array}  m5Bars    5-min bars [{high,low,close,volume}] — recent history
 * @param {Object} vwapState VWAPEngine.update() output {vwap, sd, bands}
 * @param {Object} opts      Optional overrides
 * @returns {{direction, stopLevel, targetLevel, slPts, tgtPts, rr}|null}
 */
export function evaluateVWAPSignal(m5Bars, vwapState, opts = {}) {
  const cfg = { ...DEFAULT_OPTS, ...opts };

  if (!vwapState?.vwap || !(vwapState.sd >= 0)) return null;

  const { vwap, sd } = vwapState;

  // 1. Minimum session maturity — VWAP SD grows as session progresses.
  //    Below minSD pts, VWAP is just the opening price, bands are meaningless.
  if (sd < cfg.minSD) return null;

  // 2. Need enough bars for EMA computation.
  const needed = cfg.emaSlowPeriod + cfg.holdBars;
  if (m5Bars.length < needed) return null;

  const closes = m5Bars.map(b => b.close);
  const currentClose = closes[closes.length - 1];

  // 3. Determine bias from current bar position.
  const above = currentClose > vwap;

  // 4. Hold confirmation: last holdBars bars all on same side of VWAP.
  const holdSlice = closes.slice(-(cfg.holdBars));
  const confirmed = above
    ? holdSlice.every(c => c > vwap)
    : holdSlice.every(c => c < vwap);
  if (!confirmed) return null;

  // 5. Not overextended — if price is already past maxSD, R:R is poor.
  const distFromVWAP = Math.abs(currentClose - vwap);
  if (sd > 0 && distFromVWAP > cfg.maxSD * sd) return null;

  const direction = above ? 'BUY_CALL' : 'BUY_PUT';

  // 6. EMA slope filter.
  if (cfg.emaSlope) {
    const emas = computeEMA(closes, cfg.emaSlowPeriod);
    const emaNow  = emas[emas.length - 1];
    const emaPrev = emas[emas.length - 5]; // slope over 5 bars (~25 min)
    const slopeUp = emaNow > emaPrev;
    if (direction === 'BUY_CALL' && !slopeUp) return null;
    if (direction === 'BUY_PUT'  &&  slopeUp) return null;
  }

  // 7. Levels.
  //    Stop: VWAP ± buffer*SD. Price returning to VWAP = thesis broken.
  //    CALL: stop BELOW VWAP. PUT: stop ABOVE VWAP.
  const stopLevel = above
    ? vwap - cfg.stopBuffer * sd
    : vwap + cfg.stopBuffer * sd;

  const targetLevel = above
    ? vwap + cfg.targetSD * sd
    : vwap - cfg.targetSD * sd;

  // 8. R:R gate — skip if risk too large relative to reward.
  const slPts  = Math.abs(currentClose - stopLevel);
  const tgtPts = Math.abs(targetLevel  - currentClose);
  if (slPts <= 0) return null;
  const rr = tgtPts / slPts;
  if (rr < cfg.minRR) return null;

  return { direction, stopLevel, targetLevel, slPts, tgtPts, rr };
}

/**
 * Derive option premium SL and target from index-level stops.
 * Uses delta to convert index points → premium points.
 *
 * @param {number} entryPremium  Premium at entry
 * @param {number} spotEntry     Spot index at entry
 * @param {number} stopLevel     Index stop level
 * @param {number} targetLevel   Index target level
 * @param {number} delta         Option delta (absolute)
 * @returns {{premiumSL, premiumTarget}}
 */
export function premiumLevels(entryPremium, spotEntry, stopLevel, targetLevel, delta) {
  const absDelta = Math.abs(delta) || 0.5;
  const slPts  = Math.abs(spotEntry - stopLevel);
  const tgtPts = Math.abs(targetLevel - spotEntry);

  let premiumSL = +(entryPremium - slPts * absDelta).toFixed(2);
  if (!Number.isFinite(premiumSL) || premiumSL < 1) {
    premiumSL = +(entryPremium * 0.5).toFixed(2);
  }

  const premiumTarget = +(entryPremium + tgtPts * absDelta).toFixed(2);
  return { premiumSL, premiumTarget };
}
