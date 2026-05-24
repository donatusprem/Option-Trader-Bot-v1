/**
 * Momentum setups (Path D) — built from signal-edge-probe.js findings (docs/STRATEGY-REDESIGN.md).
 *
 * The 11-year probe showed mean-reversion fades are −EV and the only robust edge is TREND
 * CONTINUATION, asymmetric to the short side. These two evaluators encode that:
 *
 *   evaluateTrendContinuation — the data-backed contender:
 *     TREND_DOWN + price loses VWAP (was above, now below) → BUY_PUT   (best measured edge)
 *     TREND_UP   + price breaks prev-day high               → BUY_CALL  (secondary edge)
 *
 *   evaluateORB — a baseline benchmark (probe showed ~0 edge; included for head-to-head WFA):
 *     morning break of the opening range high → BUY_CALL, low → BUY_PUT
 *
 * Pure functions. Stops/targets are ATR-based and ASYMMETRIC (target = rrTarget × stop) so
 * winners run — the edge grows with horizon, so don't choke it. Returns a rec or null.
 */

export const TREND_CONT_DEFAULTS = {
  atrMult: 1.5,    // stop distance = atrMult × ATR
  rrTarget: 2.0    // target distance = rrTarget × stop distance (asymmetric)
};

export const ORB_DEFAULTS = {
  morningEndMin: 720, // IST-frame minutes; 720 = 12:00 — only take ORB in the morning
  atrMult: 1.5,
  rrTarget: 2.0
};

/**
 * @param {object} ctx { regime, spot, prevClose, vwap, prevVwap, pdh, atrAbs }
 */
export function evaluateTrendContinuation(ctx, opts = {}) {
  const cfg = { ...TREND_CONT_DEFAULTS, ...opts };
  const { regime, spot, prevClose, vwap, prevVwap, pdh, atrAbs } = ctx;
  if (!Number.isFinite(spot) || !Number.isFinite(atrAbs) || atrAbs <= 0) return null;
  const stopDist = cfg.atrMult * atrAbs;
  const tgtDist = cfg.rrTarget * stopDist;
  // Accept both the production detector labels (TRENDING_UP/DOWN) and probe-proxy (TREND_UP/DOWN).
  const isDown = typeof regime === 'string' && /DOWN/.test(regime);
  const isUp = typeof regime === 'string' && /UP/.test(regime);

  if (isDown
      && Number.isFinite(prevClose) && Number.isFinite(prevVwap) && Number.isFinite(vwap)
      && prevClose >= prevVwap && spot < vwap) {
    return {
      direction: 'BUY_PUT', optionType: 'PE', setup: 'TREND_CONT',
      stopLossIndex: spot + stopDist, targetIndex: spot - tgtDist,
      reason: 'VWAP_LOSS_DOWNTREND'
    };
  }

  if (isUp
      && Number.isFinite(prevClose) && Number.isFinite(prevVwap) && Number.isFinite(vwap)
      && prevClose <= prevVwap && spot > vwap) {
    return {
      direction: 'BUY_CALL', optionType: 'CE', setup: 'TREND_CONT',
      stopLossIndex: spot - stopDist, targetIndex: spot + tgtDist,
      reason: 'VWAP_GAIN_UPTREND'
    };
  }

  return null;
}

/**
 * @param {object} ctx { spot, prevClose, orh, orl, mins, atrAbs }
 */
export function evaluateORB(ctx, opts = {}) {
  const cfg = { ...ORB_DEFAULTS, ...opts };
  const { spot, prevClose, orh, orl, mins, atrAbs } = ctx;
  if (!Number.isFinite(spot) || !Number.isFinite(atrAbs) || atrAbs <= 0) return null;
  if (!Number.isFinite(mins) || mins > cfg.morningEndMin) return null;
  const stopDist = cfg.atrMult * atrAbs;
  const tgtDist = cfg.rrTarget * stopDist;

  if (Number.isFinite(orh) && Number.isFinite(prevClose) && prevClose <= orh && spot > orh) {
    return {
      direction: 'BUY_CALL', optionType: 'CE', setup: 'ORB',
      stopLossIndex: spot - stopDist, targetIndex: spot + tgtDist, reason: 'ORB_BREAK_HIGH'
    };
  }
  if (Number.isFinite(orl) && Number.isFinite(prevClose) && prevClose >= orl && spot < orl) {
    return {
      direction: 'BUY_PUT', optionType: 'PE', setup: 'ORB',
      stopLossIndex: spot + stopDist, targetIndex: spot - tgtDist, reason: 'ORB_BREAK_LOW'
    };
  }
  return null;
}

/** Simple ATR (absolute points) from a tail of OHLC candles. */
export function atrFromTail(tail, period = 14) {
  if (!Array.isArray(tail) || tail.length < 2) return null;
  const t = tail.slice(-(period + 1));
  let sum = 0, n = 0;
  for (let i = 1; i < t.length; i++) {
    const tr = Math.max(
      t[i].high - t[i].low,
      Math.abs(t[i].high - t[i - 1].close),
      Math.abs(t[i].low - t[i - 1].close)
    );
    if (Number.isFinite(tr)) { sum += tr; n++; }
  }
  return n > 0 ? sum / n : null;
}
