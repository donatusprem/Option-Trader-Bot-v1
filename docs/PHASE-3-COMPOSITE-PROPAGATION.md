# Phase 3 — Composite → Setup Detector Propagation

> Closes the deferred WS3 hook from Phase 2.
> Strategy starts trading on the macro composite, not just FII sentiment string.

---

## Problem

Phase 2 wired `fii.compositeScore` into the **probability engine** and let `BacktestEngineV5` enrich `fii` per bar. But the **setup detector** — the gate that actually accepts/rejects a trade — never reads the composite.

Today `setup-detector.detect()` only sees `preMarket.fii_sentiment` (string: `'Bullish' | 'Bearish' | 'Neutral'`), and that string is **only used for diagnostics** — no gate, no score change. Lines `setup-detector.js:76` and `:139–150` confirm: composite is dropped on the floor before the trade decision.

Result: backtest enriches `fii.compositeScore` (`backtest-v5.js:257`) → `evaluateIncremental` builds `preMarket: { fii_sentiment: fii?.sentiment }` (`directional.js:1084`) → composite **lost in transit**.

---

## Goal

Composite score becomes a **first-class input** to setup detection, in **all three call sites**:

| Path | File | Line | Status today |
|---|---|---|---|
| Live `evaluate()` | directional.js | 678 | composite available via `featureBundle`, not passed |
| Incremental legacy | directional.js | 1081 | only `fii?.sentiment` passed |
| Incremental confluence | directional.js | 1078 | only `fii?.sentiment` passed |
| Sync wrapper | directional.js | 1013–1015 | only `fii?.sentiment` passed |

Backtest WS4 wiring already sets `fii.compositeScore` per bar — it just needs to be carried through.

---

## Workstreams

### WS1 — Plumbing: composite reaches `detect()`

**Touch**:
- `setup-detector.js detect()` signature: accept `preMarket.fiiComposite = { score, bias }` (additive, no removal of `fii_sentiment`).
- `directional.js evaluate()` (~line 681): build `preMarketCtx.fiiComposite` from `this.featureBundle?.compute?.()?.fiiComposite` if available; otherwise leave undefined.
- `directional.js evaluateIncremental()` (lines 1078, 1084): if caller passed `fii.compositeScore`, forward as `preMarket.fiiComposite = { score, bias: bandFor(score) }`.
- `directional.js evaluateIncrementalSync()` (lines 1013, 1015): same as incremental.

**Band helper** (single source of truth, mirror Phase 2 thresholds):
```
score ≥  0.5  → 'Strongly Bullish'
score ≥  0.2  → 'Bullish'
score ≤ -0.5  → 'Strongly Bearish'
score ≤ -0.2  → 'Bearish'
else          → 'Neutral'
```
Add to `setup-detector.js` as a static helper, OR import from `proba-features.js _compositeBand` (cleaner — single source). **Choice**: import; do not duplicate.

### WS2 — Gate: composite contradiction rejection

In `setup-detector.detect()`, after Gate 2 (HTF bias confirmation), before Gate 3:

```js
// ─── Gate 2.5: Macro Composite Alignment ──────────
const compScore = preMarket?.fiiComposite?.score;
if (typeof compScore === 'number') {
  if (directionIsBull && compScore <= -0.5) {
    return this._reject(`COMPOSITE CONFLICT: BUY_CALL with strongly-bearish macro (${compScore.toFixed(2)})`);
  }
  if (!directionIsBull && compScore >= 0.5) {
    return this._reject(`COMPOSITE CONFLICT: BUY_PUT with strongly-bullish macro (${compScore.toFixed(2)})`);
  }
}
```

Rationale:
- **Hard reject only at strong contradiction** (|score| ≥ 0.5). Mild composite (e.g. -0.3 vs BUY_CALL) does not block — HTF/MTF/LTF still rule.
- Symmetric thresholds match Phase 2 probability-engine bands.
- Keeps the gate boolean and logable for the rejection-counter dashboard.

### WS3 — Score: composite alignment bonus

Modify the `finalScore` computation (line 159):

```js
let compositeBonus = 0;
if (typeof compScore === 'number') {
  if (directionIsBull  && compScore >=  0.5) compositeBonus = 1;
  if (directionIsBull  && compScore >=  0.2) compositeBonus = Math.max(compositeBonus, 0.5);
  if (!directionIsBull && compScore <= -0.5) compositeBonus = 1;
  if (!directionIsBull && compScore <= -0.2) compositeBonus = Math.max(compositeBonus, 0.5);
}
const finalScore = baseConfluence - macroPenalty + memoryBonus + compositeBonus;
```

Rationale:
- **Bonus, not penalty for misalignment** (mild misalignment already softly handled by HTF gate).
- Max +1.0 mirrors `memoryBonus` ceiling — keeps factors balanced.
- The diagnostic `confluence` block (line 322) is updated to include `compositeBonus`.

### WS4 — Diagnostics: composite in rejection counters & lastSignal

- `setup-detector.js rejectionCounts`: add `compositeConflict` bucket.
- `lastSignal.diagnostics`: include `fiiComposite: { score, bias }` so dashboard can show why a trade fired/didn't.
- `_reject()` already increments via reason-string match; add the `'COMPOSITE CONFLICT'` substring to the bucket map.

### WS5 — Tests (must pin all behaviour)

**New file**: `tests/setup-detector-composite.test.js` (~6 tests)

| # | Test | Expectation |
|---|---|---|
| 1 | `BUY_CALL` direction + composite −0.6 → reject | `setup === null`, reason matches `/COMPOSITE CONFLICT/` |
| 2 | `BUY_PUT` direction + composite +0.6 → reject | same |
| 3 | `BUY_CALL` direction + composite +0.5 → bonus +1.0, setup not rejected for that reason | `diagnostics.compositeBonus === 1.0` |
| 4 | `BUY_CALL` + composite +0.3 → bonus +0.5 | `diagnostics.compositeBonus === 0.5` |
| 5 | composite undefined → no change vs Phase 2 baseline | bonus 0, no rejection added |
| 6 | composite −0.3 vs `BUY_CALL` → no reject (mild), no bonus | gate passes on this axis |

**Update**: `tests/wfa-macro-injection.test.js` — verify `fii.compositeScore` set by engine reaches `evaluateIncrementalSync` and through to `setup-detector`. New assertion: a stub strategy that records `lastSetupCall.preMarket.fiiComposite.score` sees the engine-injected value.

**Existing**: All 112 tests must still pass (Phase 0+1+2 baseline).

---

## Files Touched (planned)

```
src/analytics/setup-detector.js          — accept fiiComposite, gate, score, rejection bucket
src/strategies/directional.js            — pass composite at 4 call sites
src/analytics/proba-features.js          — export _compositeBand for shared use (or keep dup if export breaks tests)
tests/setup-detector-composite.test.js   — NEW, ~6 tests
tests/wfa-macro-injection.test.js        — extend with propagation assertion
docs/CHANGELOG.md                        — Phase 3 entry
docs/PHASE-3-COMPOSITE-PROPAGATION.md    — this file
```

---

## Acceptance Criteria

- [ ] `setup-detector.detect()` consumes `preMarket.fiiComposite.score` when present
- [ ] Strong contradiction (|score| ≥ 0.5 against trade direction) → hard reject
- [ ] Strong alignment → +1.0 confluence bonus; mild alignment → +0.5
- [ ] All 4 directional.js call sites forward composite when available
- [ ] Rejection counter has new `compositeConflict` bucket
- [ ] `lastSignal.diagnostics` exposes `fiiComposite` for dashboard
- [ ] **No regression**: 112 pre-existing tests pass
- [ ] **New coverage**: ≥6 tests on the gate/bonus/rejection behaviour
- [ ] WFA path verified: backtest macro injection actually changes setup-detector inputs
- [ ] CHANGELOG entry written

---

## Out of Scope (Phase 4+)

- AVWAP slope filtering (still side-only)
- WFA driver-side `featureBundle` construction in `scripts/run-wfa.js`
- Daily ops job for GIFT prevClose seeding
- Q-Learning agent training/removal decision

These remain on the deferred list per `MEMORY.md`.

---

## Rollback

- Composite path is additive — every change guarded by `typeof compScore === 'number'`.
- No existing field renamed or removed.
- Reverting WS2/WS3 alone removes new behaviour without breaking baseline tests.
