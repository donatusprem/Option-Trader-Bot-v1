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

  _composite() {
    if (!this.deps.fiiComposite) return null;
    // Composite is computed on demand (cheap aggregation); fall back to last snapshot if compute not present
    if (typeof this.deps.fiiComposite.compute === 'function') return this.deps.fiiComposite.compute();
    return this.deps.fiiComposite.getSnapshot?.() ?? null;
  }
}

export default MacroFeatureBundle;
