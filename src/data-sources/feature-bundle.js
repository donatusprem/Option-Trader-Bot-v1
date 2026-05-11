/**
 * MacroFeatureBundle — single read API exposing all Phase 1 macro signals.
 * Probability engine (Phase 2) reads `getBundle()` once per evaluation cycle.
 */

export class MacroFeatureBundle {
  constructor(deps = {}) {
    this.deps = deps;
  }

  getBundle() {
    return {
      giftNifty: this.deps.giftNifty?.getSnapshot?.() ?? null,
      constituents: this.deps.constituents?.getSnapshot?.() ?? null,
      usdInr: this.deps.usdInr?.getSnapshot?.() ?? null,
      oilGold: this.deps.oilGold?.getSnapshot?.() ?? null,
      fiiComposite: this._composite(),
    };
  }

  /**
   * Alias for getBundle(). Live (`src/index.js`) and backtest (`backtest-v5.js`)
   * call `featureBundle.compute()` per evaluation; the optional chaining
   * `?.compute?.()` was previously hiding the missing method as `undefined`,
   * which silently broke Phase 2 WS3 + Phase 3 macro injection in production.
   * Keeping both names lets callers pick — `getBundle` for "give me the snapshot"
   * intent, `compute` for "recompute now" intent. Internally identical.
   */
  compute() {
    return this.getBundle();
  }

  _composite() {
    if (!this.deps.fiiComposite) return null;
    // Composite is computed on demand (cheap aggregation); fall back to last snapshot if compute not present
    if (typeof this.deps.fiiComposite.compute === 'function') return this.deps.fiiComposite.compute();
    return this.deps.fiiComposite.getSnapshot?.() ?? null;
  }
}

export default MacroFeatureBundle;
