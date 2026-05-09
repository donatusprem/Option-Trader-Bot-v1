/**
 * FII Composite Score — single normalized score ∈ [-1, +1] blending:
 *   - GIFT Nifty bias (35%)
 *   - Cash-market FII flow ratio (30%)
 *   - USD/INR intraday trend (15%)
 *   - Constituent breadth (20%)
 *
 * Output is read by probability-engine in Phase 2; for now exposed via getSystemState().
 */

const BIAS_MAP = { STRONG_BULL: 1, BULL: 0.5, NEUTRAL: 0, BEAR: -0.5, STRONG_BEAR: -1 };

export class FiiCompositeScore {
  constructor({ giftNifty = null, fiiTracker = null, usdInr = null, constituents = null } = {}) {
    this.gift = giftNifty;
    this.fii = fiiTracker; // existing src/analytics/fii-scraper.js style — needs getBias()
    this.usd = usdInr;
    this.cons = constituents;
    this.snapshot = { score: 0, components: {}, ts: null };
  }

  compute() {
    const g = this.gift?.getSnapshot?.() || null;
    const f = this._fiiBias();
    const u = this.usd?.getSnapshot?.() || null;
    const c = this.cons?.getSnapshot?.() || null;

    const giftScore = BIAS_MAP[g?.bias] ?? 0;
    const fiiScore = (f.ratio - 0.5) * 2; // 0..1 → -1..+1
    const usdScore = u?.intradayTrend === 'INR_STRONG' ? 0.5 : u?.intradayTrend === 'INR_WEAK' ? -0.5 : 0;
    const breadthScore = c?.breadthScore ?? 0;

    const score = +(0.35 * giftScore + 0.30 * fiiScore + 0.15 * usdScore + 0.20 * breadthScore).toFixed(3);

    this.snapshot = {
      score,
      components: { giftScore, fiiScore, usdScore, breadthScore },
      ts: Date.now(),
    };
    return this.snapshot;
  }

  _fiiBias() {
    // Phase 2: prefer unified getSnapshot() (now implemented on FIISentimentTracker too).
    // Legacy getBias() and bare-.ratio fallbacks retained for tests + backward compat.
    if (typeof this.fii?.getSnapshot === 'function') return this.fii.getSnapshot();
    if (typeof this.fii?.getBias === 'function') return this.fii.getBias();
    if (this.fii?.ratio != null) return { ratio: this.fii.ratio };
    return { ratio: 0.5 };
  }

  getSnapshot() {
    return { ...this.snapshot };
  }
}

export default FiiCompositeScore;
