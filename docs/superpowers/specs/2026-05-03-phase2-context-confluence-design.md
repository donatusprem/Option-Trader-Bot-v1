# Phase 2 — Context Engine + Confluence Detector

**Date:** 2026-05-03
**Author:** Brainstorming session preceding Phase 2 plan
**Status:** Approved by user; ready for plan creation
**Parent spec:** [2026-05-02-confluence-signal-architecture-design.md](./2026-05-02-confluence-signal-architecture-design.md) (§5 Phase 2)
**Predecessor:** Phase 1 plan [2026-05-02-phase1-avwap-vp-foundations.md](../plans/2026-05-02-phase1-avwap-vp-foundations.md) — delivered, 50/50 tests, commits `001df1b → 9c29aa6`.

---

## 1. Why this spec exists

The parent spec sketched Phase 2 in 1.5 pages. Phase 1's results changed two things that need to be folded into the Phase 2 design:

1. **AVWAP gate is now real and discriminating** (Window 0: 2840 rejections, Window 1: 2676). Phase 1 proved the data plumbing. The leak that remains is *not* gate quality — it's setup composition.
2. **PF still fails** despite the cleaner gate (Window 0 PF 0.58, Window 1 PF 1.16 on the 2-window smoke). The CHANGELOG flagged this explicitly as Phase 2's job.

This spec resolves the four `§10` open questions from the parent spec and pins down the implementation contracts that the parent spec left at sketch-level.

## 2. Decisions locked this session

| # | Decision | Choice | Rationale |
|---|---|---|---|
| 1 | Phase 2 scope | **Strict** — confluence replaces *setup composition* only. Strike selection, premium SL conversion, position sizing, R:R targeting all stay as in current `directional.js` / `setup-detector.js`. | A/B variable-isolation discipline. If PF still leaks after this phase, we know it's downstream — surface area for Phase 2.5. |
| 2 | A/B mechanism | **Strategy-level mode flag.** `evaluateIncremental(args, { mode: 'legacy' \| 'confluence' })`. WFA worker gains `--mode`; `legacy` is default so existing baselines stay reproducible. | Cheapest plumbing, lets a single WFA run produce both distributions for window-by-window PF deltas. |
| 3 | AVWAP anchor scope | **All 8 anchors.** Phase 1 already ships `session`, `pdh`, `pdl`. Phase 2 adds `or_high`, `or_low`, `last_bos_bull`, `last_bos_bear`, `last_sweep`, `vix_spike`. | User chose comprehensive over minimal; correctness > minimum delta. |
| 4 | BoS/sweep/VIX-spike event mechanism | **Pull (snapshot diff).** ContextEngine receives the per-bar `structure` snapshot from `StructureDetector.analyzeMultiTF` (already computed by V5 / `directional.evaluate`) and diffs against the prior frame. VIX-spike is detected internally from a 60-bar rolling mean+stdev. | Zero changes to `StructureDetector` public surface; no event-emitter introduced; single source of truth. |
| 5 | Module naming | `src/analytics/context-engine.js` and `src/analytics/confluence-detector.js`. | Matches existing `*-detector` / `*-engine` convention. |

## 3. Pipeline shape

```
                    ┌────────────────────────────────┐
   futures bar ────▶│ ContextEngine.update(bar, ctx) │──▶ snapshot {
   spot bar     ───▶│                                │       avwap: { session, pdh, pdl, or_h, or_l,
   vix          ───▶│  - AVWAPEngine (8 anchors)     │              last_bos_bull, last_bos_bear,
   structure    ───▶│  - CompositeVP (today + 5d)    │              last_sweep, vix_spike },
   (snapshot)       │  - PriorBoS/sweep/vixDiff      │       vp:   { developing: {poc,vah,val},
                    └────────────────────────────────┘             naked: [{date,poc}, ...] }
                                  │                          }
                                  ▼
                    ┌────────────────────────────────┐
                    │ ConfluenceDetector.detect(     │──▶ zones: [
                    │    snapshot, structure, htf)   │      { priceLow, priceHigh, direction,
                    │                                │        score, contributors, invalidation }
                    │  - collect candidate levels    │      ... ]
                    │  - cluster within 0.20%        │
                    │  - score & filter ≥2           │
                    └────────────────────────────────┘
                                  │
                                  ▼
                ┌──────────────────────────────────────────┐
                │ setup-detector.detectFromConfluence(     │
                │   { view, structure, zones, preMarket }) │
                │                                          │  on success →
                │   1. LTF trigger gate (mandatory)        │     { setup: 'CONFLUENCE_<dir>',
                │   2. spot ∈ zone in trigger direction    │       direction, entryPrice,
                │   3. pick highest-scoring eligible zone  │       stopLoss, target,
                │   4. anchor SL to zone.invalidation      │       level, reason, diagnostics }
                │   5. target = 1:2 R:R w/ opposing-HTF cap│
                │      (UNCHANGED arithmetic from legacy)  │
                └──────────────────────────────────────────┘
                                  │
                                  ▼
       directional.evaluateIncremental(...) — strike / sizing / trade construction
       (UNCHANGED — receives a confluence-shaped setup obj instead of legacy-shaped)
```

**Critical isolation property:** the union of changes is bounded to (a) two new modules in `src/analytics/`, (b) a new `detectFromConfluence` method on the existing setup-detector class, (c) a `mode` parameter threaded through `directional.evaluateIncremental` and `backtest-v5.js`, (d) a `--mode` CLI flag on the WFA harness. Strike selection, position sizing, premium-SL conversion, target multiple, lifecycle, exit rules — none change.

## 4. ContextEngine — `src/analytics/context-engine.js`

### 4.1 Construction

```js
new ContextEngine({
  vpTickSize: 0.5,           // matches VolumeProfileEngine default
  vpHistoryDays: 5,          // rolling N-day naked POC window
  vixSpikeStdevs: 2,         // VIX 2σ trigger
  vixWindowBars: 60,         // 60-min rolling mean/stdev
  maxAnchors: 8,             // hard cap; oldest non-static evicted on overflow
})
```

Static anchors (`session`, `pdh`, `pdl`, `or_high`, `or_low`) never count toward the cap-eviction loop; only the dynamic ones (`last_bos_bull`, `last_bos_bear`, `last_sweep`, `vix_spike`) can be replaced when a new event of the same class fires.

### 4.2 Anchor lifecycle

| Anchor | Registered | Cleared | Notes |
|---|---|---|---|
| `session` | First futures bar of the IST session (≥ 09:15) | New session day | Already wired in V5 (Phase 1). |
| `pdh`, `pdl` | First bar of session, seeded from prior-day extremes (tracked internally) | New session day | Already wired in V5 (Phase 1). |
| `or_high`, `or_low` | First bar at-or-after 09:30 IST, seeded from rolling 09:15-09:29 high/low computed from futures bars | New session day | New in Phase 2. |
| `last_bos_bull`, `last_bos_bear` | When `structure.htf.lastBoS` changes identity (`direction` + `level` tuple) vs prior frame and `direction` matches the anchor | Replaced by next BoS of same direction; cleared on session roll | BoS only flows from HTF (15m); MTF doesn't emit `lastBoS`. Pull diff by `(direction, level)` — see §4.3. `lastBoS` shape today: `{ direction, level, brokenAt }` — `brokenAt` is a candle-index that shifts as bars stream, so it's unusable as identity; `level` is stable. |
| `last_sweep` | When `structure.mtf.sweeps` head changes identity (`type` + `sweptLevel` tuple) vs prior frame | Replaced; cleared on session roll | Direction-tagged but registered as a single anchor (most recent wins). Sweep shape today: `{ type, sweptLevel, closeBelow|closeAbove, formedAt }` — `formedAt` is a candle-index (same instability), so identity is `(type, sweptLevel)`. |
| `vix_spike` | When current VIX exceeds rolling 60-bar mean by ≥ `vixSpikeStdevs` × stdev | Cleared on session roll OR when VIX falls back inside +1σ for 5 consecutive bars | Internal computation; ContextEngine consumes raw VIX scalar. |

### 4.3 `update(bar, ctx)` contract

```js
contextEngine.update({
  futuresCandle,    // {date, open, high, low, close, volume, oi?} — null is allowed and the update is a no-op (matches Phase 1's "skip when no futures bar at this minute" behavior)
  vix,              // current India VIX scalar
  structure,        // output of structureDetector.analyzeMultiTF(view) — full snapshot, not just deltas
}) → snapshot       // see §4.4
```

ContextEngine does not consume spot candles — AVWAP/VP signals derive entirely from futures, and the consumer (setup-detector) uses spot for proximity checks against the snapshot's levels.

**Diff algorithm (BoS):** maintain `_lastBosId = { BULL: null, BEAR: null }` where each id is the string `"<level>"` (or null). After each `update`, read `structure.htf.lastBoS` (only HTF emits BoS — MTF does not). If non-null, compute `id = String(lastBoS.level)` and compare against `_lastBosId[lastBoS.direction]`. If different, register/replace `last_bos_bull` or `last_bos_bear` at the current futures bar and update the stored id. Note: `lastBoS.brokenAt` is a candle-array index that shifts as the rolling window slides, so it is unusable as identity — `level` is the only stable field.

**Diff algorithm (sweep):** maintain `_lastSweepId = null` as `"<type>:<sweptLevel>"`. Inspect `structure.mtf.sweeps[0]` (most recent — the array is appended chronologically). Compute `id = sweeps[0].type + ":" + sweeps[0].sweptLevel`. If different from stored id, register/replace `last_sweep` at the current futures bar. Same rationale: `formedAt` is a shifting index; `(type, sweptLevel)` is the stable identity.

**VIX-spike:** maintain a circular buffer of length `vixWindowBars`. On each `update`, compute mean+stdev. If `vix > mean + vixSpikeStdevs * stdev` AND `vix_spike` anchor is not currently active, register it on the current futures bar. Clear when VIX returns to mean+1σ for 5 consecutive bars (debounce).

### 4.4 `snapshot()` shape

```js
{
  avwap: {
    session:        { vwap, sd, bands, anchoredAt, anchorPrice, meta },
    pdh:            { ... } | undefined,
    pdl:            { ... } | undefined,
    or_high:        { ... } | undefined,
    or_low:         { ... } | undefined,
    last_bos_bull:  { ... } | undefined,
    last_bos_bear:  { ... } | undefined,
    last_sweep:     { ... } | undefined,
    vix_spike:      { ... } | undefined,
  },
  vp: {
    developing:     { poc, vah, val, totalVolume, sentiment },  // today, futures-fed
    naked:          [{ date, poc, untouched: true }, ...],      // prior N days, POCs not yet touched today
  },
  // OIWindow lives here in Phase 3; intentionally omitted in Phase 2.
}
```

### 4.5 Composite VP — naked POC tracker

ContextEngine wraps a `VolumeProfileEngine` instance for today's developing profile (already implemented in Phase 1). New behavior:

- On session roll, snapshot `{date, poc, vah, val}` of the just-completed session into a deque of capacity `vpHistoryDays = 5`. Reset the developing engine.
- Each bar, walk the deque and mark a prior POC as "tagged" if today's price range `[low, high]` overlaps it within `vpTickSize`. Tagged POCs drop out of `snapshot.vp.naked`.

No separate composite-profile arithmetic is computed; "naked POCs" are the only cross-session emission. Keeps memory bounded and the data structure trivially testable.

`vp.developing.sentiment` in the snapshot is computed by ContextEngine using the most recent futures-bar close it has seen (delegating to `VolumeProfileEngine.getLevels(lastClose).sentiment`). ContextEngine therefore needs to retain `_lastFutClose` across `update` calls — single scalar, no allocation cost.

## 5. ConfluenceDetector — `src/analytics/confluence-detector.js`

### 5.1 API

```js
import { ConfluenceDetector } from './confluence-detector.js';

const zones = ConfluenceDetector.detect(snapshot, structure, htf, {
  zoneTolerancePct: 0.002,   // 0.20% — matches setup-detector ZONE_TOLERANCE_PCT
  scoreThreshold: 2,         // zones below this are dropped
});
```

Pure function. No internal state. Stateless callable from `directional.evaluateIncremental` per bar.

### 5.2 Candidate level enumeration

| Source | Levels emitted | Direction |
|---|---|---|
| `snapshot.avwap[name]` for each active anchor | `vwap`, `bands.lower1`, `bands.upper1` | Each direction-tagged: spot below band → BULL pull-toward (mean reversion); spot above → BEAR. The vwap mid is direction-neutral and tagged BOTH (contributes to both sides of clustering). |
| `snapshot.vp.developing` | `poc`, `vah`, `val` | `poc` BOTH; `vah` BEAR (resistance); `val` BULL (support). |
| `snapshot.vp.naked` | each `poc` | BOTH (acts as a magnet either way). |
| `structure.mtf.fvgs` | `(low+high)/2` | BULL if `type === 'BULL'`; BEAR otherwise. |
| `structure.mtf.orderBlocks` | `(low+high)/2` | Same. |
| `structure.mtf.sweeps` | `sweptLevel` | Sweep direction reverses, so BULL sweep emits BULL level. |

OI-derived levels (Phase 3) are intentionally not enumerated here.

### 5.3 Clustering

1. Build two flat arrays — `bullLevels` and `bearLevels` — by source enumeration above. BOTH-tagged levels go into both arrays.
2. Sort each array ascending by price.
3. Greedy single-link cluster: walk sorted; current cluster extends as long as `nextPrice ≤ clusterMax + clusterMean * zoneTolerancePct`. When the gap is wider, close the cluster and start a new one. O(N log N) total.
4. Each cluster becomes a candidate zone with `priceLow = min(prices)`, `priceHigh = max(prices)`, `direction = BULL|BEAR`, `contributors = [...source-tagged-levels]`.

A cluster appearing in *both* `bullLevels` and `bearLevels` (via shared BOTH-tagged levels) is NOT automatically dropped — but the scoring rule penalizes exact overlap: if a zone has the same priceLow/priceHigh in both lists with no direction-exclusive contributor on either side, both are dropped (chop neighborhood). See §5.4.

### 5.4 Scoring

```
score = 0
score += count(AVWAP contributors in cluster)         // each band counts 1; vwap mid counts 1
score += count(VP contributors in cluster)            // poc, vah, val, naked-poc each 1
score += count(structural contributors in cluster)    // fvg, ob, sweep each 1
score += 1 if cluster.direction === htf.bias          // HTF alignment bonus
score += 1 if cluster contains ≥1 contributor of EACH of {AVWAP, VP, structural} kinds  // tri-source bonus
```

Filter: `score < scoreThreshold` (default 2) → drop.

Chop suppression: if a BULL zone and a BEAR zone share `priceLow`/`priceHigh` to within `zoneTolerancePct/2`, drop both (no exclusive direction).

### 5.5 `invalidation`

For each zone, `invalidation = ` a *raw* price level beyond which the cluster's defining contributor is broken. Computed in priority order, **without ATR padding** (ATR is added by `setup-detector` so the detector stays pure / candle-history-free):

1. If cluster contains a structural zone (FVG/OB/sweep), use the opposite edge of the widest such structural contributor: BULL → `min(structural.low)`; BEAR → `max(structural.high)`. (`setup-detector.detectFromConfluence` then subtracts/adds `0.5 × ATR_5m` — matches the legacy SL anchoring at `setup-detector.js:182-184`.)
2. Else if cluster contains an AVWAP anchor with `bands.lower2` / `bands.upper2`, use the 2σ band on the opposite side.
3. Else (VP-only cluster), use `priceLow − priceLow * 0.002` (BULL) or `priceHigh + priceHigh * 0.002` (BEAR).

This three-way fallback gives `setup-detector` something to anchor SL to without a structural contributor being mandatory. The ATR pad is applied in setup-detector only when the structural branch fires.

## 6. Setup-detector confluence path — modify `src/analytics/setup-detector.js`

Add a sibling method to `detect`:

```js
SetupDetector.prototype.detectFromConfluence({ view, structure, zones, preMarket }) {
  // Gate 1: LTF trigger must exist (UNCHANGED from legacy)
  if (!structure.ltf.trigger) return this._reject('LTF no trigger');
  const directionIsBull = structure.ltf.trigger.direction === 'BUY_CALL';

  // Gate 2: filter zones to trigger direction and to spot proximity
  const spot = view.m1[view.m1.length - 1].close;
  const dirZones = zones.filter(z =>
    (directionIsBull ? z.direction === 'BULL' : z.direction === 'BEAR')
    && spot >= (z.priceLow  - spot * ZONE_TOLERANCE_PCT)
    && spot <= (z.priceHigh + spot * ZONE_TOLERANCE_PCT)
  );
  if (dirZones.length === 0) return this._reject('CONFLUENCE no-zone-at-price');

  // Gate 3: pick highest-scoring zone (ties broken by tightest band)
  const zone = dirZones.sort((a, b) => b.score - a.score
    || (a.priceHigh - a.priceLow) - (b.priceHigh - b.priceLow))[0];

  // Gate 4: SL = zone.invalidation + ATR pad (only when invalidation came from structural branch),
  //          then clampSL — matches legacy arithmetic.
  const closes = view.m5.map(c => c.close);
  const highs5 = view.m5.map(c => c.high);
  const lows5  = view.m5.map(c => c.low);
  const atr5 = TechnicalIndicators.ATR(highs5, lows5, closes, 14) || spot * 0.001;
  const usedStructural = zone.contributors.some(c => c.kind === 'structural');
  let structuralSL = usedStructural
    ? (directionIsBull ? zone.invalidation - atr5 * 0.5 : zone.invalidation + atr5 * 0.5)
    : zone.invalidation;

  // Honour LTF trigger invalidation if tighter and ≥ 0.5 × ATR (UNCHANGED logic)
  if (structure.ltf.trigger.invalidation != null) { /* same as legacy */ }
  structuralSL = clampSL(structure.ltf.trigger.direction, spot, structuralSL, atr5);

  // Target: SAME 1:2 R:R + opposing-HTF cap as legacy (lines 211-223 of setup-detector.js)
  const risk = Math.abs(spot - structuralSL);
  let target = directionIsBull ? spot + risk * 2 : spot - risk * 2;
  /* ... same htf.nextOpposingHigh/Low cap logic ... */

  return {
    setup: directionIsBull ? 'CONFLUENCE_BULL' : 'CONFLUENCE_BEAR',
    direction: structure.ltf.trigger.direction,
    entryPrice: spot,
    stopLoss: structuralSL,
    target,
    level: { price: (zone.priceLow + zone.priceHigh) / 2, label: 'Confluence', type: 'confluence-zone' },
    reason: `CONFLUENCE score=${zone.score} contributors=[${zone.contributors.map(c => c.kind).join(',')}] + ${structure.ltf.trigger.type}`,
    diagnostics: {
      htf: { bias: structure.htf.bias, structure: structure.htf.structure },
      zone: { score: zone.score, low: zone.priceLow, high: zone.priceHigh, contributors: zone.contributors },
      ltf: { trigger: structure.ltf.trigger.type },
      atr5: atr5.toFixed(1),
    },
  };
}
```

The legacy `detect(...)` method is **untouched**.

## 7. Plumbing — mode flag

### 7.1 `src/strategies/directional.js`

```diff
- async evaluateIncremental({ view, vwap, smc, vix, fii, avwap }) {
+ async evaluateIncremental({ view, vwap, smc, vix, fii, avwap, contextSnapshot }, opts = {}) {
+   const mode = opts.mode || 'legacy';
    // ... structure analysis (UNCHANGED) ...
-   const setup = this.setupDetector.detect({ view, structure, preMarket: { fii_sentiment: fii?.sentiment }, vwap, smc, avwap });
+   let setup;
+   if (mode === 'confluence') {
+     const zones = ConfluenceDetector.detect(contextSnapshot, structure, structure.htf);
+     setup = this.setupDetector.detectFromConfluence({ view, structure, zones, preMarket: { fii_sentiment: fii?.sentiment } });
+   } else {
+     setup = this.setupDetector.detect({ view, structure, preMarket: { fii_sentiment: fii?.sentiment }, vwap, smc, avwap });
+   }
```

### 7.2 `src/analytics/backtest-v5.js`

- Instantiate `const contextEngine = new ContextEngine({...})` alongside the existing `avwap` / `volumeProfile` instances.
- In the main loop, after `structureDetector` runs (or pass the structure produced by `strategy.evaluateIncremental` — but easier: lift the `structureDetector.analyzeMultiTF(view)` call into the engine loop and pass `structure` into both `contextEngine.update` and `evaluateIncremental`).
- After `contextEngine.update(...)`, take `contextSnapshot = contextEngine.snapshot()` and pass it into `evaluateIncremental`.
- Accept `opts.mode` from constructor / run params; thread through to `evaluateIncremental`.

In `legacy` mode, `contextEngine` is constructed but its snapshot is discarded inside `directional.evaluateIncremental` — keeping the same per-bar work in both modes makes WFA timings comparable.

### 7.3 `scripts/wfa-worker.js`, `scripts/run-wfa.js`

- Add `--mode=legacy|confluence` (default `legacy`) CLI flag in `run-wfa.js`.
- Worker forwards `mode` into `BacktestEngineV5.run({ ..., mode })`.
- Worker's `gateFailReason` taxonomy stays unchanged but adds `confluence_no_zone` rejection bucket.

A single WFA invocation runs only one mode. To produce the A/B comparison, run twice with different output filenames; comparison harness (out of scope for Phase 2 — manual `node scripts/compare-wfa.js a.json b.json` is fine) reads both.

## 8. Test plan (TDD-ordered)

| # | Test file | What it locks | Notes |
|---|---|---|---|
| 1 | `tests/context-engine-anchors.test.js` | Anchor lifecycle: PDH→session→OR→BoS→sweep→VIX-spike, with snapshot assertions after each event. | Drives `addAnchor`, `_lastBosTs` diff, VIX rolling mean, eviction cap. |
| 2 | `tests/context-engine-naked-poc.test.js` | Composite VP: 3-day fixture; day 3 emits day 1+2 POCs as naked; day 3 price tags day 1 POC → it drops from naked. | Drives session-roll snapshot + tag-tracker. |
| 3 | `tests/confluence-detector-cluster.test.js` | Greedy single-link clustering: 5 levels at varied gaps produce expected cluster boundaries within 0.20%. | Pure function. Trivial to fixture. |
| 4 | `tests/confluence-detector-score.test.js` | Scoring: AVWAP-only zone scores 1 (filtered); AVWAP+VP zone scores 2 (passes); HTF-aligned scores +1; tri-source scores +1. | Locks the scoring formula numerically. |
| 5 | `tests/confluence-detector-invalidation.test.js` | Invalidation fallback chain: structural-priority → AVWAP-2σ → VP-only-fallback. | One fixture per branch. |
| 6 | `tests/setup-detector-confluence.test.js` | `detectFromConfluence` end-to-end: LTF trigger gate, zone-direction filter, SL=invalidation+ATR-clamp, target=2R or HTF-cap. | Mirrors the legacy `detect` test shape. |
| 7 | `tests/directional-mode-flag.test.js` | `evaluateIncremental({...}, { mode: 'legacy' })` calls `setupDetector.detect`; `{ mode: 'confluence' }` calls `detectFromConfluence`. Spy-based. | Locks the routing contract. |
| 8 | `tests/backtest-v5-confluence-smoke.test.js` | V5 runs cleanly in `confluence` mode on a 5-day fixture; non-zero `confluence_no_zone` rejections; trades flow. | Mirrors Phase 1's smoke shape. |

Existing 50/50 baseline must stay green throughout. Each test goes red → minimal impl → green → commit (per `superpowers:test-driven-development`).

## 9. Exit criterion

**Pass:** WFA on 2022-2023 (smoke, 2 windows) and 2022-2025 (full, all windows) shows the `confluence` mode beats `legacy` mode on **median window PF** AND **max-DD** on **≥ 60% of windows**. PF must be measured per-window using the same combo set; combos that produce zero trades in either mode are excluded from the percentage.

**Soft floor:** confluence-mode trade frequency must stay ≥ 0.3 trades/day across the full WFA span. Below that, drop `scoreThreshold` from 2 to 1 (LTF trigger then becomes the dominant filter) and re-run before declaring failure — this matches the parent spec §7 mitigation.

**Fail:** if confluence cannot beat legacy on the 60% target even after the threshold drop, do not promote the mode. Trigger a separate brainstorm before Phase 3.

## 10. What this phase intentionally does NOT do

- Does **not** modify strike selection, position sizing, premium-SL conversion, target multiple, or lifecycle / exit rules.
- Does **not** wire OIWindow into ContextEngine (Phase 3).
- Does **not** call `BiasEngine` from the trade path or implement the veto rules (Phase 3).
- Does **not** touch `directional.evaluate` (the live, non-incremental path). Phase 2 ships A/B in WFA only; live wiring happens after the WFA result earns it.
- Does **not** change `RegimeDetector` or its inputs.
- Does **not** introduce a per-trade ML filter (Phase 4, gated on Phases 2-3 passing).

## 11. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Confluence over-filters at session open (no naked POC, no BoS yet, OR not closed). | Phase 2 exit criterion's 0.3-trades/day soft floor + threshold-drop fallback. |
| AVWAP anchor proliferation creates spurious confluence. | Hard cap at 8 (5 static + 3 dynamic slots); oldest dynamic anchor evicted. |
| Composite VP memory unbounded if session-roll detection fails. | `vpHistoryDays = 5` cap + assert in `update` that history length never exceeds it. |
| Pull-diff misses BoS that fires + reverts in the same bar. | Acceptable — same-bar reversal is noise for an anchor that lives ≥ minutes. Diff at frame granularity is the correct resolution. |
| WFA worker regresses on legacy mode timings due to extra ContextEngine work. | ContextEngine is wall-clock-bounded — even with 8 anchors + 5d VP, per-bar work is O(constant). Smoke-time WFA in legacy mode before merging Phase 2 to baseline. |

## 12. Deliverables

- `src/analytics/context-engine.js` — new, ~250 LOC.
- `src/analytics/confluence-detector.js` — new, ~180 LOC.
- `src/analytics/setup-detector.js` — `detectFromConfluence` method added; `detect` untouched.
- `src/strategies/directional.js` — `evaluateIncremental` accepts `opts = {mode}` + `contextSnapshot`; `evaluate` untouched.
- `src/analytics/backtest-v5.js` — instantiates ContextEngine; lifts structure analysis to engine loop; threads `opts.mode`.
- `scripts/run-wfa.js` + `scripts/wfa-worker.js` — `--mode` flag.
- 8 new test files per §8.
- WFA smoke result in CHANGELOG showing both modes' rejection mixes and PF deltas.

## 13. Open items deferred (not blocking Phase 2)

- Per-strike OI verification from aeron7 — Phase 3 pre-flight.
- Phase 4 XGBoost scope decision — not addressed in this spec; remains gated in parent spec.
- Live-mode wiring of confluence path — Phase 2.5 if WFA earns it.
- `compare-wfa.js` two-run aggregator script — manual JSON diff is acceptable for Phase 2; build only if WFA cycle frequency justifies it.

---

**Next step:** invoke `superpowers:writing-plans` to break this spec into a TDD-ordered implementation plan (eight tests, eight files, 1-2 sessions).
