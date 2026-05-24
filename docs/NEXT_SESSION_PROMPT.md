# Next Session Prompt — Copy & Paste This

```
Continuing work on NAD Sniper v4.3 Nifty Options Trading Bot.

## Mandatory First Steps
1. Read @CLAUDE.md (architecture rules + session protocol).
2. Read @docs/CHANGELOG.md (top entries: 2026-05-18 PM + AM).
3. Run `npm test` — baseline must show 234/234 pass.
4. Skim @docs/architecture/architecture.json for current module map + ISSUE-001..007 list.
5. Open @docs/architecture/architecture-map.html if visual review helps.

## State as of 2026-05-18 PM
- Tests: 234/234 ✓
- Phase 8 retrain pipeline VERIFIED end-to-end in bypass mode. Snapshot/restore working.
- Two bugs fixed today:
  - `scripts/pretrain-q.js` import path (was `../utils/math.js` → now `../src/utils/math.js`)
  - `scripts/run-wfa.js:309` — IS↔OOS bypass flag parity (OOS=0 mystery solved with 2-line fix)
- Regime thresholds in `src/analytics/regime-detector-v2.js` TEMPORARILY loosened (HMM emaSlope 0.2→0.005; rules ADX 40→25; BREAKOUT atrRatio 1.5→1.2 bbWidth 5→3). NOT production tuning — just plumbing-verify values.
- Smoke pipeline result (with --bypass-regime): W1 WFOE 20.95 / W2 WFOE 0.81 / median 20.95. Suspect-high; smoke artifact from 8-combo cherry-pick.

## Open issues (ranked)
- **P0 — ISSUE-001 regime HMM unit-mismatch.** Bypass mode tests ST-flip-only path. Production directional strategy still blocked by regime gate. Real fix = sample 2022-2026 emaSlope distribution, set threshold from quantile, OR drop HMM weight in `detect()` merge, OR replace HMM with calibrated rules.
- **P1 — ISSUE-002 stale optimized-params.json (2026-05-05).** Predates Phase 6/7/9 shields. Re-tune after ISSUE-001 fix.
- **P2 — ISSUE-007 hardcoded thresholds.** Migrate ADX/atrRatio/emaSlope/profit-lock magic numbers from .js files into config/*.json so WFA can grid-search them.

## Recommended next moves
1. **Fix regime HMM properly** (biggest leverage). Without it, all backtest results are on the wrong strategy (simpleMode/ST-flip). The temp loosening I left is not a fix.
2. **Full WFA run** (`npm run wfa:ab`) — once regime fixed, A/B baseline vs rich macro on full grid.
3. **Strategy review** — once full WFA produces credible WFOE, decide: pretrain Q → flip useQLearning, or ship rule-only.

## Watch for
- Temporary regime loosening in `regime-detector-v2.js` is NOT meant to ship. Either replace with data-driven thresholds or revert before live use.
- Bypass-mode results don't represent the live bot. Don't mistake high bypass WFOE for strategy validation.
- `optimized-params.json` is overwritable when WFOE ≥ 0.6 — current value (0.875 from 2026-05-05) could be silently replaced if you run full pipeline. Snapshot util in `scripts/lib/model-snapshot.js` is the safety net.

## Session protocol reminder
- Append a CHANGELOG entry at end of session.
- Update memory if anything surprising surfaces.
- Run `npm test` before AND after edits.
```
