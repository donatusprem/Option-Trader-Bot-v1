# Confluence-Driven Signal Architecture (NAD Sniper v5)

**Date:** 2026-05-02
**Author:** Pre-implementation design for next session
**Status:** Draft — awaiting user review before plan creation
**Supersedes:** Implicit "structure-only" pipeline in `directional.js` v4.3

---

## 1. Problem statement

The current pipeline (`directional.js` v4.3) is structure-led: HTF bias + MTF zone + LTF trigger compose a setup, then VWAP and regime act as gates. Three measurable failures motivate a redesign:

1. **VWAP gate is degenerate.** It runs on spot NIFTY (volume = 0), so it behaves as TWAP. The gate at [setup-detector.js:144-151](src/analytics/setup-detector.js#L144-L151) is rejecting and accepting setups based on a flat-line indicator. Same defect applies to `volumeProfile.update(bar.close, bar.volume)` at [backtest-v5.js:95](src/analytics/backtest-v5.js#L95).
2. **OI buildup classifier is dead code on the trade path.** `BiasEngine.classifyFuturesOI` ([bias-engine.js:238](src/analytics/bias-engine.js#L238)) is a complete, correct implementation of the long-buildup / short-buildup matrix. `BiasEngine` is not imported by `directional.js` or `setup-detector.js`. Its outputs never reach trade decisions.
3. **WFA collapse on recent regimes.** Session 6 audit: 2024-Q4 → 2025-Q1 windows produce PF 0.40-0.55 vs ~0.84 median. 0/33 windows passed the WFA gate in the killed full-grid run. The structure pipeline alone is not robust to recent regime drift.

These are **input quality** problems, not a strategy problem. Three of four research candidates (AVWAP, volume profile, OI buildup) directly close those gaps. XGBoost does not — it would learn the same starved features harder and overfit to the regime it was trained on.

## 2. Audit of existing code (research item C)

| Module | State | What's salvageable | What's broken |
|---|---|---|---|
| `src/indicators/avwap.js` | Built, **unwired** | All of it. Multi-anchor, O(1)/bar, refuses zero-volume bars (good defense). | Nothing — needs caller to register anchors and feed futures candles. |
| `src/analytics/volume-profile.js` | Wired but degenerate | Bucket arithmetic, POC + 70% VA expansion. | (a) `_getSentiment()` called without `currentPrice` arg → always returns NEUTRAL. (b) Session-only; no composite, no naked-POC tracking. (c) `update(price, volume)` not `update(candle)` so callers strip OHLC info. (d) Fed spot bars where volume=0. |
| `src/analytics/bias-engine.js` | Built, **never called from directional path** | OI classifier is correct. Bias decision logic is reasonable. | Not imported by `directional.js` / `setup-detector.js` / `backtest-v5.js`. Verified via grep. |
| `src/strategies/directional.js` | Production | Structure→setup→strike→sizing scaffolding, DTE/delta/premium gates, position-sizing. | Calls `setupDetector.detect(...)` with degenerate VWAP and no AVWAP/VP/OI inputs. |
| `src/analytics/setup-detector.js` | Production | Multi-TF gating logic, SL anchoring, R:R targeting. | The "VWAP confluence" gate is the degenerate one. No AVWAP/VP/OI awareness. |

**Implication for the redesign:** AVWAP can be wired with no rewrite. Volume profile needs a moderate refactor (composite mode + bug fix). OI integration needs a new caller, not new logic — `classifyFuturesOI` is reusable.

## 3. Architectural shift

### Current (gate-based)

```
candles → VWAP/SMC/regime → setup-detector(HTF + MTF + LTF + VWAPgate) → strike → trade
                                                                         ↑
                                                             AVWAP/VP/OI not present
```

### Proposed (confluence-driven)

```
futures candles ──┬→ ContextEngine (AVWAP anchors, composite VP, OI window)
spot candles ─────┤
OI snapshots ─────┘                 ↓
                            confluence zones (price ranges + direction + score + invalidation)
                                    ↓
                  ConfluenceDetector → align with structure (HTF bias, MTF zones)
                                    ↓
                     LTF trigger fires INTO a confluence zone → trade
                                    ↓
              BiasEngine acts as veto-only (extreme OI/FII conflict aborts the trade)
```

The key shift: **AVWAP / VP / OI are signal generators, not filters**. The setup *is* the confluence event. Structure becomes one of multiple confluence inputs, not the sole signal source.

### Why this works for NIFTY specifically

- Spot has no tape; futures is where institutional flow lives. Running AVWAP/VP on futures volume restores actual liquidity-weighted reference levels.
- India is one of the few markets where OI footprint at strikes is the closest available proxy to an order-book read. Aggregate-futures OI buildup classifies the *direction of fresh positioning* — high-signal information that the current pipeline ignores.
- Multi-anchor AVWAP creates structural references without parameter optimization: anchors are events (BoS, sweep, VIX spike), not numeric tunables. This avoids the WFA collapse mode where rule thresholds drift out of regime.

## 4. Components

### 4.1 ContextEngine (new — `src/analytics/context-engine.js`)

Single owner of stateful market context. Updated once per bar in the main loop and the V5 backtest engine.

**Responsibilities:**
- Maintains `AVWAPEngine` instance with these anchors registered/managed:
  - `session` — opens at 09:15 daily, clears at 15:30
  - `pdh`, `pdl` — registered at session open from `PreMarketEngine`
  - `or_high`, `or_low` — registered at 09:30 (15-min OR close)
  - `last_bos_bull`, `last_bos_bear` — registered when `StructureDetector` emits a BoS
  - `last_sweep` — registered when `StructureDetector` emits a sweep
  - `vix_spike` — registered when India VIX rises >2σ over 5min (anchor on the futures bar at the spike)
- Maintains a `CompositeVolumeProfile` instance:
  - Today's developing profile (futures-fed)
  - Rolling list of prior 5 sessions' completed profiles (for naked-POC scan)
  - Emits HVN/LVN, naked POCs (untested levels from prior sessions still untouched today)
- Maintains an `OIWindow` (new struct): rolling 5-min, 15-min, 30-min OI deltas with classification windows
  - Reuses `BiasEngine.classifyFuturesOI` per window
  - Emits dominant class per window (e.g. "5m=LONG_BUILDUP, 15m=LONG_BUILDUP, 30m=NEUTRAL → fresh-long regime")
- Subscribes to `StructureDetector` BoS/sweep events to manage AVWAP anchor lifecycle.

**Inputs per bar:** `{ futuresCandle, spotCandle, vix, structureEvents }`. Optional: `oiSnapshot` if not already in `futuresCandle.oi`.

**Output (snapshot):** `{ avwaps: {...}, vp: { developing, naked }, oi: { w5, w15, w30 } }`

### 4.2 ConfluenceDetector (new — `src/analytics/confluence-detector.js`)

Pure function over a ContextEngine snapshot + structure. Emits zones, no state.

**Algorithm:**
1. Collect candidate levels with direction:
   - AVWAP bands ±1σ from each active anchor (each band is a level; AVWAP itself is mean-reversion)
   - Composite VP: developing POC, VAH, VAL, naked POCs from prior sessions (each is a magnet)
   - Structure: active FVGs, OBs, swept levels (from `StructureDetector`)
   - OI-implied levels (Phase 3 only — see §6): heavily-defended strikes from per-strike OI
2. Cluster levels within `ZONE_TOLERANCE_PCT = 0.20%` of each other → confluence zone
3. Score each zone:
   - +1 per AVWAP band in cluster
   - +1 per VP level in cluster
   - +1 per structural zone in cluster
   - +1 if cluster aligns with HTF bias direction
   - +1 if 5-min and 15-min OI windows both confirm direction (Phase 3)
4. Filter: zones with score ≥ 2 only. Drop zones tagged by both directions (chop).

**Output:** `[{ priceLow, priceHigh, direction, score, contributors: [...], invalidation }]`. `invalidation` is the level beyond which any contributor is broken.

### 4.3 Setup composition (modified — `src/analytics/setup-detector.js`)

Replace the structure-first gating with confluence-first composition:

```
Old:  HTF bias gate → MTF zone hunt → LTF trigger → VWAP gate → trade
New:  ConfluenceDetector zones → filter to spot-near-zone → LTF trigger → BiasEngine veto check → trade
```

`SL` is anchored to zone `invalidation`. Target is the next opposing confluence zone (yields adaptive R:R) rather than fixed 1:2.

### 4.4 BiasEngine veto (modified usage — same `bias-engine.js` file)

Currently unused on trade path. New usage: called once after a confluence trade is composed, with the OI/basis/FII inputs that Context already has. **Veto rules:**
- Confluence says BUY_CALL but `oi.w15 == LONG_UNWINDING` AND `fiiBias.sentiment == 'Bearish'` → veto.
- Confluence says BUY_PUT but `oi.w15 == SHORT_COVERING` AND `fiiBias.sentiment == 'Bullish'` → veto.
- Otherwise, attach bias output as diagnostic; do not influence the trade.

This is intentionally narrow — bias as a *vote* (current bias-engine.js logic) hasn't earned trust to override confluence. Veto only on extreme contradiction.

### 4.5 V5 engine wiring (modified — `src/analytics/backtest-v5.js`)

- Replace `volumeProfile.update(bar.close, bar.volume)` (spot, volume=0) with `contextEngine.update({ futuresCandle, spotCandle, vix, structureEvents })`.
- Pass `contextEngine.snapshot()` into `directional.evaluateIncremental` as a new param.
- Requires the WFA worker to load `nifty_fut_continuous_minute_wfa.json` alongside spot data and feed bars to context.

## 5. Phase plan (next 4 sessions)

### Phase 1 — Foundations (1 session, ~1 day)

**Goal:** Real AVWAP and real volume profile, both fed by futures, both visibly improving the existing pipeline before any architectural change.

Files touched:
- `src/analytics/volume-profile.js` — fix `_getSentiment` bug; add `update(candle)` overload; add `composite mode` (rolling N-day naked POC tracker).
- `src/analytics/backtest-v5.js` — load futures file alongside spot; feed VP `update(futuresBar)` instead of `(bar.close, bar.volume)`.
- `src/strategies/directional.js` — instantiate `AVWAPEngine`; register session/PDH/PDL anchors at appropriate ticks; pass AVWAP snapshot into `setupDetector.detect`.
- `src/analytics/setup-detector.js` — replace VWAP-on-spot gate with AVWAP-on-futures gate (interim — keeps current architecture but on real signal).

Tests:
- `tests/avwap.test.js` — already exists (verify); add 2-anchor + zero-volume scenarios.
- `tests/volume-profile.test.js` — composite mode + sentiment with current price; naked POC scan.
- WFA smoke run on 2022-2023 to confirm no regression vs current 4-combo baseline.

**Exit criterion:** Smoke-run WFA shows non-zero VWAP-rejection variance (proof that the gate is no longer flat) and 2022-2023 PnL within ±10% of baseline.

### Phase 2 — Confluence Engine (1-2 sessions)

Files touched:
- `src/analytics/context-engine.js` — new, ~200 LOC.
- `src/analytics/confluence-detector.js` — new, ~150 LOC.
- `src/strategies/directional.js` — call ContextEngine.update each bar; pass snapshot to ConfluenceDetector; pass zones to setup-detector.
- `src/analytics/setup-detector.js` — new entry path: `detectFromConfluence(zones, ltfTrigger, structure)`. Old `detect()` retained behind `--legacy` flag for A/B WFA comparison.

Tests:
- `tests/context-engine.test.js` — anchor lifecycle: PDH→session→BoS→sweep, with snapshots after each event.
- `tests/confluence-detector.test.js` — cluster scoring, conflicting-direction filtering, invalidation calculation.
- `tests/setup-detector-confluence.test.js` — ensure new path produces zone-anchored SLs.

**Exit criterion:** A/B WFA on 2022-2025 shows the new pipeline beats legacy on PF and max-DD on at least 60% of windows. If not, revisit confluence scoring before proceeding.

### Phase 3 — OI integration (1 session, contingent on data availability)

**Pre-flight check:** Verify per-strike OI history availability from aeron7 source. If unavailable, scope drops to aggregate-futures-OI only (~30% of the lift).

Files touched:
- `src/analytics/context-engine.js` — wire `OIWindow` using existing `BiasEngine.classifyFuturesOI`.
- `src/analytics/confluence-detector.js` — add OI scoring contributions.
- `src/strategies/directional.js` — call BiasEngine veto post-confluence.
- (If per-strike OI available) `src/analytics/oi-strike-tracker.js` — new module, tracks call-writer / put-writer OI shift around current spot.

Tests:
- `tests/oi-window.test.js` — class transitions across the four buildup states.
- `tests/bias-veto.test.js` — extreme-conflict veto rules.

**Exit criterion:** WFA-on-2024-Q4-to-2025-Q1 specifically — these are the windows that collapsed in Session 6. New pipeline must lift PF in this segment (target: median PF ≥ 0.85 vs current 0.40-0.55).

### Phase 4 — XGBoost meta-filter (optional, gated on Phase 2-3 success)

**Only if** Phases 1-3 produce a pipeline that passes WFA gate on ≥60% of windows. If we're still failing on inputs, ML on top will overfit harder.

Files touched:
- `scripts/train-xgboost-meta.js` — new. Walk-forward training using existing WFA window splits.
- `src/analytics/meta-filter.js` — new. Loads model, scores `confluence + zone + AVWAP-distance + VP-zone + OI-class + ToD + VIX + regime` features.
- `src/strategies/directional.js` — Stage-2 filter after confluence + LTF trigger fire.

Constraints:
- Walk-forward retrain quarterly; never use future data.
- Monotonic constraints on regime/VIX features (boosting can flip these accidentally).
- Reject any model that doesn't beat the confluence-only baseline on every WFA window.
- Per-window retrain results stored in `data_bank/xgb-models/<window>.json` for audit.

## 6. Data dependencies

| Dependency | Source | Status | Risk |
|---|---|---|---|
| Minute futures candles 2022-2023 | aeron7 GitHub (via `github-data-source.js`) | ✓ harvested clean (Session 6 fix) | None |
| Minute futures candles 2024-2025 | TBD — Kite paid OR Kaggle | ⚠ Phase B continuation in CHANGELOG action #7 | **Blocks Phase 2 WFA on recent regime**. Workaround: Phase 2 A/B uses 2022-2023 only; Phase 3 needs 2024-Q4 specifically. |
| Aggregate futures OI | aeron7 (in candle.oi field) | ✓ 99.98% coverage | Minor (post-close singletons; document, do not fix) |
| Per-strike option OI | TBD — likely aeron7 has it; needs verification | ❓ unverified | Phase 3 scope reduces from "high lift" to "moderate lift" if unavailable |
| India VIX minute | data_bank/india_vix_minute_wfa.json | ✓ present | None |

**Action before Phase 2 starts:** verify aeron7 per-strike OI directory structure. If absent, plan Phase 3 around aggregate OI only.

## 7. Risks and what we'll do about them

1. **Confluence over-filters in low-volatility days.** If zone scoring requires ≥2 contributors, days with no AVWAP/VP/structure agreement produce zero trades. Mitigation: Phase 2 exit criterion includes minimum trade count check; if frequency drops below 0.3 trades/day, lower threshold to 1 contributor + LTF trigger.
2. **AVWAP anchor proliferation.** Adding too many anchors creates spurious confluence (everything hits something). Mitigation: cap active anchors at 6; oldest non-session anchor evicted when limit hit.
3. **Composite VP memory growth.** N-day rolling list of histograms could grow large. Mitigation: cap at 5 sessions; older profiles compress to top-3 nodes only.
4. **Veto rules too aggressive.** Phase 3 BiasEngine veto could kill profitable counter-trend trades. Mitigation: log veto events but make veto opt-in via config flag; A/B compare vetoed-vs-not.
5. **WFA continues to collapse on 2024-Q4.** If Phase 3 still shows PF < 0.85 in that segment, problem is not AVWAP/VP/OI — it's regime detection or strike selection. Will trigger separate brainstorm.

## 8. Test strategy

- TDD per `superpowers:test-driven-development`: write the failing test for each new module first.
- Existing 34/34 baseline must stay green throughout.
- Each phase ends with a WFA run; phase does not progress until exit criterion is met.
- A/B switch via `evaluateIncremental(candles, { mode: 'legacy' | 'confluence' })` so we can re-run baselines from current main any time.

## 9. What this design intentionally does NOT do

- Does not rewrite `directional.js` end-to-end. Strike selection, position sizing, DTE/delta/premium gates, and lifecycle are all retained as-is.
- Does not change the LTF trigger detector. Pin/engulf/micro-BoS logic in SMC engine is left untouched.
- Does not change the regime detector. Phase 3 may motivate a regime-detector rebuild based on volume-profile state, but that's a separate spec.
- Does not change the WFA harness, parameter grid, or gate thresholds. CHANGELOG action #4 (loosening gate) is orthogonal and proceeds independently.
- Does not introduce per-trade ML for entry timing. XGBoost is meta-filter only, post-trigger.

## 10. Open questions for user before plan creation

1. Per-strike OI availability — should we block on verifying aeron7 (or alternative) before approving Phase 3, or proceed with aggregate-only fallback as default?
2. A/B WFA harness — comfortable with adding `--legacy` flag to retain old setup-detector path, or prefer hard cutover?
3. Phase 4 XGBoost — explicit "skip unless Phases 1-3 succeed" gate, or scope it out of this spec entirely and revisit later?
4. Naming — "Confluence Engine" / "Context Engine" land OK, or prefer different module names? Current naming convention is short and descriptive (regime-detector, structure-detector, setup-detector).

---

**Next step on approval:** invoke `superpowers:writing-plans` to break Phase 1 into a concrete TDD-ordered implementation plan.
