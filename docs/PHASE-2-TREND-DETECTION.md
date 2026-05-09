# Phase 2 — Trend Detection Overhaul

> **Goal**: close the gaps left after Phase 1. AVWAP, probability engine, and the macro feature bundle exist but are not wired into the live entry path. WFA backtest never sees macro. FII tracker has 3 shapes that fii-composite tolerates by ducktyping.

**Pre-conditions**: Phase 0 ✅ + Phase 1 ✅ — 99/99 tests pass on `npm test`.
**Acceptance**: `npm test` ≥ 99 + new tests; `node --check` clean on touched files; CHANGELOG updated.

---

## Survey Findings (where the gaps are)

| Gap | Symptom | Where |
|---|---|---|
| AVWAP not in live entry | `evaluate()` calls `setupDetector.detect({ ... avwap })` **without** an avwap snapshot — only `evaluateIncremental` (backtest) supplies it | `src/strategies/directional.js:676` |
| Probability engine deaf to macro | `index.js _computeLightweightProbability` (line ~760) hardcodes `fiiData: { ratio: 0.5, net: 0, bias: 'Neutral' }` | `src/index.js:760-777` |
| Probability engine ignores fiiComposite score | `proba-features.js` reads `fiiData.ratio/.net/.bias` only; no `compositeScore` consumed; `probability-engine` `fiiBias` table has no entry for composite | `src/analytics/proba-features.js:128-130`, `probability-engine.js:65-72` |
| FII shape duct-tape | `fii-composite._fiiBias()` tolerates 3 shapes via `if (typeof getBias) ... if (typeof getSnapshot) ...` | `src/data-sources/fii-composite.js:43-52` |
| WFA blind to macro | `backtest-v5.js` ignores `featureBundle` — no injection point | `src/analytics/backtest-v5.js:240-245`, `309-322` |

---

## Workstream 1 — Unify FII tracker API

### Change

Add `getSnapshot()` to `FIISentimentTracker` returning the same shape as the dedicated `data-sources/*` modules, so `fii-composite._fiiBias()` can drop its 3-way duct-tape.

### Touch

`src/analytics/fii-scraper.js` — append after `getBias()`:

```js
getSnapshot() {
  return {
    ratio: this.fiiData.longRatio,
    netBuy: this.fiiData.netBuy,
    bias: this.currentBias,
    source: this.fiiData.source,
    ts: this.fiiData.lastUpdated,
  };
}
```

`src/data-sources/fii-composite.js` — simplify `_fiiBias()` to just `this.fii?.getSnapshot?.() ?? { ratio: 0.5 }`. Keep the `?.ratio` direct fallback so unit tests with bare-object stubs still work.

### Verify

`tests/data-sources/fii-composite.test.js` "dual FII shapes" still passes with the simpler impl.

---

## Workstream 2 — Wire AVWAP into LIVE entry

### Change

`directional.js evaluate()` already creates a `contextEngine` snapshot at line ~630. The `ctxSnapshot.avwap` field is the AVWAP map (see `context-engine.js:144-148`). Pass it through to `setupDetector.detect`.

### Touch

`src/strategies/directional.js` around line 676:

```js
// BEFORE
const setup = this.setupDetector.detect({ 
  view, structure, preMarket: preMarketCtx, vwap: vwapState, smc: smcState,
  strategyParams, volumeProfile
});

// AFTER
const setup = this.setupDetector.detect({ 
  view, structure, preMarket: preMarketCtx, vwap: vwapState, smc: smcState,
  avwap: ctxSnapshot?.avwap || null,   // ← Phase 2 wiring
  strategyParams, volumeProfile
});
```

### Why

`setup-detector.js:249-259` already implements an AVWAP confluence gate keyed on `avwap.session.vwap`. Without the snapshot it's a dead branch. The fix is one parameter, no logic change.

### Verify

New test `tests/setup-detector-avwap.test.js`:
- Pass `avwap: { session: { vwap: 25000 } }` with bull setup at spot=24900 → expect rejection `AVWAP CONFLICT: BUY_CALL < session AVWAP`.
- Same setup with spot=25100 → expect setup not rejected on AVWAP grounds (other gates still apply).

---

## Workstream 3 — Activate probability engine with macro

### Changes

**3a — Inject `compositeScore` into proba-features**

`src/analytics/proba-features.js` `buildFeatures(marketState)`:

```js
fiiCompositeScore: marketState.fiiCompositeScore ?? 0,
fiiCompositeBias: this._compositeBand(marketState.fiiCompositeScore ?? 0),
```

Add helper:

```js
_compositeBand(score) {
  if (score >= 0.5)  return 'Strongly Bullish';
  if (score >= 0.2)  return 'Bullish';
  if (score <= -0.5) return 'Strongly Bearish';
  if (score <= -0.2) return 'Bearish';
  return 'Neutral';
}
```

**3b — Consume composite in probability-engine**

`src/analytics/probability-engine.js` `computeTableProbability` — replace the `fiiKey` derivation:

```js
// Prefer composite-derived bias when available; falls through to legacy fiiBias.
let fiiKey = features.fiiCompositeBias || features.fiiBias || 'Neutral';
if (fiiKey?.includes?.('Institutional')) fiiKey = 'Institutional Synergy';
const fiiProbs = this.probabilityTables.fiiBias[fiiKey] || { up: 0.45, down: 0.40, flat: 0.15 };
```

**3c — Feed `fiiCompositeScore` from index.js**

`src/index.js` `_computeLightweightProbability` (line ~760):

```js
const macro = this.featureBundle?.compute?.() || {};
const fiiCompositeScore = macro?.fiiComposite?.score ?? 0;
const marketState = {
  ...,
  fiiCompositeScore,                       // ← new field
  fiiData: { ratio: 0.5, net: 0, bias: 'Neutral' },  // legacy fallback retained
};
```

### Verify

- `tests/probability-engine-macro.test.js` — pass `marketState.fiiCompositeScore=+0.7` → expect `result.features.fiiCompositeBias === 'Strongly Bullish'` and `result.probabilities.up > 0.5`.
- Symmetric test for `score=-0.7`.
- `score=0` → falls back to `'Neutral'` band (no regression vs current behavior).

---

## Workstream 4 — WFA macro consumption

### Change

`BacktestEngineV5` accepts an optional `featureBundle` injector. When the WFA driver provides one, the backtest passes its score into the strategy's evaluation path via the `fii` field (which is what `evaluateIncremental` already reads as `fii?.sentiment`).

### Touch

`src/analytics/backtest-v5.js`:

1. Constructor accepts `featureBundle` (or null).
2. In the per-bar loop (line ~244), before calling `strategy.evaluateIncremental`, blend the macro score:

```js
const macro = this.featureBundle?.compute?.() || null;
const fii = fiiHistory[barDate] || { sentiment: 'Neutral', ratio: 0.5 };
if (macro?.fiiComposite) fii.compositeScore = macro.fiiComposite.score;
```

3. Strategy doesn't change in v5.0 — the field is documented and consumable; full propagation into `evaluateIncremental → setupDetector` is a Phase 3 task. Keeping the strategy untouched preserves WFA comparability.

### Verify

`tests/wfa-macro-injection.test.js` — instantiate `BacktestEngineV5` with a stub `featureBundle.compute()` returning `{ fiiComposite: { score: 0.7 } }`. Run a 2-bar dataset. Expect the engine accepts the bundle without throwing and that `fii.compositeScore` is observed in a tap point (or the test exercises construction + smoke run).

---

## Test Plan

| File | New tests | Covers |
|---|---|---|
| `tests/data-sources/fii-composite.test.js` | (update existing dual-shape test) | unified getSnapshot path |
| `tests/setup-detector-avwap.test.js` | 2 | AVWAP gate active in live wiring |
| `tests/probability-engine-macro.test.js` | 3 | composite → bias band → probs |
| `tests/wfa-macro-injection.test.js` | 1-2 | engine accepts featureBundle |

Target: **+6-8 tests** → 105-107 total. No regression.

---

## Sequencing

1. WS1 (FII unify) — smallest surface, low risk
2. WS2 (AVWAP) — single-line wiring + test
3. WS3 (probability) — three coordinated touches
4. WS4 (WFA hook) — additive injection point only
5. Tests + final regression
6. CHANGELOG + memory

Estimated: 1 session if no surprises (standard architectural risk).
