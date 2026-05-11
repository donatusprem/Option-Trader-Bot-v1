/**
 * AVWAPEngine — Anchored VWAP. Multiple anchors run in parallel; each is an
 * O(1)-per-bar incremental accumulator (same shape as VWAPEngine but without
 * the daily reset).
 *
 * Anchors are user-defined: session open, prior-day high/low/close, swing
 * pivots, structural events (BoS, sweep, FVG fill). Caller is responsible
 * for adding/removing anchors as those events happen.
 *
 * Convention: pass futures candles (real volume) for VWAP signal, not spot.
 * Spot Nifty has effectively zero volume — running VWAP on it is a TWAP in
 * disguise (see audit 2026-05-02).
 */

// Phase 4: per-anchor history depth used for slope estimation. 10 bars on a 5m
// timeframe = 50 minutes of context — long enough to filter intra-bar noise,
// short enough to catch trend reversals.
const SLOPE_HIST_SIZE = 10;

export class AVWAPEngine {
  constructor() {
    /** @type {Map<string, AnchorState>} */
    this.anchors = new Map();
  }

  /**
   * Register a new anchor. Idempotent: re-adding the same name resets it.
   * @param {string} name        — caller-defined id, e.g. "session", "pdh", "swing_2026-05-01"
   * @param {Object} candle      — the bar that triggered the anchor (its tp seeds the AVWAP)
   * @param {Object} [meta]      — opaque metadata (anchor price, why, source bar timestamp)
   */
  addAnchor(name, candle, meta = {}) {
    this.anchors.set(name, {
      name,
      cumPV: 0,
      cumPV2: 0,
      cumVol: 0,
      anchoredAt: candle?.date ?? null,
      anchorPrice: candle ? (candle.high + candle.low + candle.close) / 3 : null,
      lastVwap: null,
      lastSd: 0,
      vwapHist: [], // ring buffer (max SLOPE_HIST_SIZE) for slope estimation
      meta,
    });
    if (candle) this._applyToAnchor(name, candle);
  }

  /** Drop an anchor (e.g. its structural reason was invalidated). */
  removeAnchor(name) { this.anchors.delete(name); }

  /** Drop ALL anchors. Use before re-seeding for a new session if desired. */
  clear() { this.anchors.clear(); }

  /**
   * Update every active anchor with a new bar. O(A) per bar where A = #anchors.
   * @param {Object} candle — {date, open, high, low, close, volume}
   * @returns {Object} snapshot keyed by anchor name → { vwap, sd, bands, anchoredAt, meta }
   */
  update(candle) {
    for (const name of this.anchors.keys()) this._applyToAnchor(name, candle);
    return this.snapshot();
  }

  _applyToAnchor(name, candle) {
    const a = this.anchors.get(name);
    if (!a) return;
    const tp = (candle.high + candle.low + candle.close) / 3;
    const vol = candle.volume || 0;
    if (vol <= 0) {
      // Skip zero-volume bars rather than synthesising volume=1; that
      // synthesis is what made spot-VWAP behave like TWAP. Real-volume
      // sources (futures) won't hit this branch in normal hours.
      return;
    }
    a.cumPV += tp * vol;
    a.cumPV2 += tp * tp * vol;
    a.cumVol += vol;
    const vwap = a.cumPV / a.cumVol;
    const variance = Math.max(0, (a.cumPV2 / a.cumVol) - vwap * vwap);
    a.lastVwap = vwap;
    a.lastSd = Math.sqrt(variance);
    // Slope buffer: append, cap to SLOPE_HIST_SIZE.
    a.vwapHist.push(vwap);
    if (a.vwapHist.length > SLOPE_HIST_SIZE) a.vwapHist.shift();
  }

  /**
   * Compute slope (per-bar delta) and slopePct (normalized by current vwap)
   * from the anchor's vwap history. Returns null when fewer than 2 samples
   * exist — early-anchor bars are noise; let callers treat as "permissive".
   */
  _computeSlope(a) {
    const h = a.vwapHist;
    if (!h || h.length < 2) return { slope: null, slopePct: null };
    const first = h[0];
    const last = h[h.length - 1];
    const slope = (last - first) / (h.length - 1);
    const slopePct = last > 0 ? slope / last : 0;
    return { slope, slopePct };
  }

  /** Read-only snapshot for the strategy / setup detector. */
  snapshot() {
    const out = {};
    for (const [name, a] of this.anchors) {
      if (a.lastVwap == null) continue;
      const { slope, slopePct } = this._computeSlope(a);
      out[name] = {
        vwap: a.lastVwap,
        sd: a.lastSd,
        slope,            // per-bar delta in price units (null if hist < 2)
        slopePct,         // normalized: slope / current vwap
        histLen: a.vwapHist.length,
        bands: {
          upper1: a.lastVwap + a.lastSd,
          lower1: a.lastVwap - a.lastSd,
          upper2: a.lastVwap + 2 * a.lastSd,
          lower2: a.lastVwap - 2 * a.lastSd,
        },
        anchoredAt: a.anchoredAt,
        anchorPrice: a.anchorPrice,
        meta: a.meta,
      };
    }
    return out;
  }

  /** Convenience: get a single anchor's current AVWAP, or null. */
  get(name) {
    const a = this.anchors.get(name);
    return a?.lastVwap ?? null;
  }

  /** Active anchor names. */
  list() { return [...this.anchors.keys()]; }
}

export default AVWAPEngine;
