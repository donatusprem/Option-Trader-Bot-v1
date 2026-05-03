# Next Session Prompt — Copy & Paste This

```
I'm continuing work on the NAD Sniper v4.3 Nifty Options Trading Bot — Phase 2 of the Confluence Signal Architecture.

## Mandatory First Steps
1. Read @CLAUDE.md for architecture rules and session protocol.
2. Read @docs/CHANGELOG.md (top entry: 2026-05-03 Session 8) for the Phase 2 brainstorm decisions and spec pointer.
3. Read @docs/superpowers/specs/2026-05-03-phase2-context-confluence-design.md — the Phase 2 design spec, fully resolved (all 5 open questions locked: strict scope, mode-flag A/B, all 8 AVWAP anchors, pull-diff event mechanism, `context-engine.js` / `confluence-detector.js` naming).
4. Run `npm test` to verify baseline (50/50 pass after Phase 1 commits 001df1b → 9c29aa6).

## Phase 2 in one paragraph
Build `src/analytics/context-engine.js` (8 AVWAP anchors + composite VP with naked-POC tracking; consumes the per-bar `structure` snapshot via pull-diff; emits a stateful snapshot per bar) and `src/analytics/confluence-detector.js` (pure function: clusters levels within 0.20%, scores by source contributor count + HTF alignment + tri-source bonus, filters score ≥ 2, emits zones with raw `invalidation`). Add `setup-detector.detectFromConfluence(...)` as a sibling to `detect(...)`; wire a `mode: 'legacy'|'confluence'` flag through `directional.evaluateIncremental` → `backtest-v5.js` → WFA worker `--mode`. **No changes to strike selection, premium-SL conversion, position sizing, or R:R targeting** — that's the Phase 2 isolation discipline.

## What Needs To Happen Next (in order)
1. **Confirm spec.** Read the Phase 2 spec end-to-end. If anything needs adjusting (especially the scoring formula in §5.4, the invalidation fallback chain in §5.5, or the exit criterion in §9), edit the spec first.
2. **Invoke `superpowers:writing-plans`.** Break the spec into a TDD-ordered implementation plan (the §8 test table is your starting point: 8 tests, ~8 files, 1-2 sessions).
3. **Execute the plan.** Follow `superpowers:executing-plans` discipline; one failing test → minimal impl → green → commit per task. Use `superpowers:subagent-driven-development` if subagent quota is healthy (Phase 1 hit the quota mid-plan and ran inline — fine if it happens again).
4. **Smoke WFA both modes** at end of phase. Record PF / max-DD / trade-frequency deltas in CHANGELOG. Exit criterion: confluence mode beats legacy on ≥ 60% of windows on PF AND max-DD with ≥ 0.3 trades/day soft floor.

## Rules For This Session
- Run `npm test` before AND after every change.
- Append to `docs/CHANGELOG.md` at end of session.
- If extending any interface, grep for ALL consumers and update them (CLAUDE.md mandatory rule #4).
- Phase 2 strict scope: do **not** modify strike selection, premium-SL conversion, position sizing, R:R targeting, lifecycle, exit rules, regime detector, or `directional.evaluate` (live path). Only `evaluateIncremental` gets the mode flag.
- Both modes (`legacy` and `confluence`) must remain green in WFA after this phase — `legacy` is the rollback safety net.

## Deferred (not Phase 2's job)
- Per-strike OI verification (aeron7) — Phase 3 pre-flight.
- BiasEngine veto rules — Phase 3.
- XGBoost meta-filter — Phase 4, gated.
- Live-mode wiring of confluence path — Phase 2.5 if WFA earns it.
```
