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

/* ─────────────────────────────────────────────────────────────────────────
 * VWAP CROSSOVER (literal cross) — added 2026-05-25
 *
 * Entry on a FRESH cross of session VWAP:
 *   prev close on one side, current close on the other → enter that direction.
 *   - cross ABOVE VWAP  → BUY_CALL
 *   - cross BELOW VWAP  → BUY_PUT
 *   - optional crossLookback: require the N bars before the cross to all sit on
 *     the opposite side (filters fakeouts / chop whipsaw).
 *   - optional EMA slope filter aligns the cross with momentum.
 *   - stop at VWAP ∓ stopBuffer*SD (price returning across = thesis broken).
 *   - target at VWAP ± targetSD*SD.
 *
 * NOTE: the 11y signal-edge probe found naive VWAP crosses are weak in chop
 * (PF ~0.55). The crossLookback + EMA-slope gates exist to lift that; WFA
 * decides whether any combo clears WFOE ≥ 0.6.
 * ──────────────────────────────────────────────────────────────────────── */
export const CROSS_DEFAULTS = {
  crossLookback: 1,     // bars before the cross that must be on the opposite side (1 = just the prev bar)
  targetSD: 1.0,        // target at VWAP ± N*SD
  stopBuffer: 0.25,     // stop at VWAP ∓ N*SD
  maxSD: 2.5,           // skip if already > N*SD from VWAP (stale cross)
  minSD: 8,             // session maturity gate (≈30 min in)
  emaSlope: true,       // require EMA slope in trade direction
  emaSlowPeriod: 21,    // EMA period for slope filter
  minRR: 0.5,           // minimum reward:risk
};

/**
 * Evaluate whether the current bar is a fresh VWAP crossover entry.
 *
 * @param {Array}  m5Bars    5-min bars [{high,low,close,volume}] — recent history
 * @param {Object} vwapState VWAPEngine.update() output {vwap, sd, bands}
 * @param {Object} opts      Optional overrides (see CROSS_DEFAULTS)
 * @returns {{direction, stopLevel, targetLevel, slPts, tgtPts, rr, setup}|null}
 */
export function evaluateVWAPCross(m5Bars, vwapState, opts = {}) {
  const cfg = { ...CROSS_DEFAULTS, ...opts };

  if (!vwapState?.vwap || !(vwapState.sd >= 0)) return null;
  const { vwap, sd } = vwapState;

  // 1. Session maturity — VWAP/SD meaningless in the first ~30 min.
  if (sd < cfg.minSD) return null;

  const lookback = Math.max(1, cfg.crossLookback | 0);

  // 2. Need enough bars for EMA + lookback confirmation.
  const needed = cfg.emaSlowPeriod + lookback + 1;
  if (m5Bars.length < needed) return null;

  const closes = m5Bars.map(b => b.close);
  const n = closes.length;
  const curr = closes[n - 1];
  const prev = closes[n - 2];

  // 3. Fresh cross on THIS bar (prev one side, curr the other).
  const aboveNow = curr > vwap;
  const abovePrev = prev > vwap;
  const crossedUp = aboveNow && !abovePrev;
  const crossedDown = !aboveNow && abovePrev;
  if (!crossedUp && !crossedDown) return null;

  // 4. Lookback confirmation — the bars before the cross all on the opposite side.
  if (lookback > 1) {
    const prior = closes.slice(n - 1 - lookback, n - 1);
    const ok = crossedUp ? prior.every(c => c <= vwap) : prior.every(c => c >= vwap);
    if (!ok) return null;
  }

  const direction = crossedUp ? 'BUY_CALL' : 'BUY_PUT';

  // 5. Stale-cross guard.
  const distFromVWAP = Math.abs(curr - vwap);
  if (sd > 0 && distFromVWAP > cfg.maxSD * sd) return null;

  // 6. EMA slope filter.
  if (cfg.emaSlope) {
    const emas = computeEMA(closes, cfg.emaSlowPeriod);
    const emaNow = emas[emas.length - 1];
    const emaPrev = emas[emas.length - 5]; // slope over ~25 min
    const slopeUp = emaNow > emaPrev;
    if (direction === 'BUY_CALL' && !slopeUp) return null;
    if (direction === 'BUY_PUT' && slopeUp) return null;
  }

  // 7. Levels — stop just past VWAP, target a band away.
  const stopLevel = crossedUp
    ? vwap - cfg.stopBuffer * sd
    : vwap + cfg.stopBuffer * sd;
  const targetLevel = crossedUp
    ? vwap + cfg.targetSD * sd
    : vwap - cfg.targetSD * sd;

  // 8. R:R gate.
  const slPts = Math.abs(curr - stopLevel);
  const tgtPts = Math.abs(targetLevel - curr);
  if (slPts <= 0) return null;
  const rr = tgtPts / slPts;
  if (rr < cfg.minRR) return null;

  return { direction, stopLevel, targetLevel, slPts, tgtPts, rr, setup: 'VWAP_CROSS' };
}
