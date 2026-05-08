# PHASE 0: QUICK CHECKLIST (Print & Use)

**Duration**: 5 days | **Owner**: Opus 4.7

---

## Day 1: Delete Dead Code + Consolidate Regimes

```
□ Delete: src/strategies/vertical-spread-strategy.js
□ Delete: src/analytics/setup-detector-v3.js
□ Delete: src/analytics/confluence-detector.js
□ Delete: src/analytics/regime-detector.js (original)

□ Edit src/index.js:
  □ Remove 3 unused strategy imports
  □ Remove 3 unused strategy instantiations
  □ Update getSystemState() to use regimeDetectorV2 only
  
□ Edit src/strategies/directional.js:
  □ Change regimeDetector → regimeDetectorV2

□ Test: npm test → 34/34 pass ✓
```

---

## Day 2: API Heartbeat + Daily Trade Reset

```
□ Create: src/monitoring/kite-heartbeat.js (new file, ~60 lines)
  
□ Edit src/index.js:
  □ Add KiteHeartbeat import
  □ Instantiate in constructor
  □ Call start() in start() method
  □ Call stop() in stop() method
  □ Check heartbeat status in executionLoop()
  □ Expose heartbeatStatus in getSystemState()

□ Edit dashboard/index.html:
  □ Add heartbeat status display (API OK/DOWN indicator)

□ Edit src/risk/risk-manager.js:
  □ Add getISTDate() helper method
  □ Replace UTC date → IST date in daily trade check

□ Add test: tests/risk-manager.test.js
  □ New test: "daily trade reset uses IST date, not UTC"

□ Test: npm test → 34/34 pass ✓
```

---

## Day 3: Exit/Risk Coupling

```
□ Edit src/execution/lifecycle-manager.js:
  □ Calculate inFlightLoss in evaluateExits()
  □ Return inFlightLoss from evaluateExits()
  □ Pass inFlightLoss to riskManager.validate() in executeEntry()

□ Edit src/risk/risk-manager.js:
  □ Accept inFlightLoss parameter in validate()
  □ Adjust daily budget: remaining = limit - (current + inFlight)
  □ Reject trades if (current + inFlight + new) > daily limit

□ Add test: tests/risk-manager.test.js
  □ New test: "validate() rejects trade when in-flight losses exceed budget"

□ Test: npm test → 34/34 pass ✓
```

---

## Day 4-5: Data Gap Bridge

```
□ Search Kaggle: "Nifty 50 futures 1 minute OHLCV 2023-2025"

□ Download + validate:
  □ Check timezone: Should be IST (09:15 AM open, not 03:45 UTC)
  □ Check format: timestamp, open, high, low, close, volume, oi
  □ Check for NaN: All OHLCV values present

□ Merge datasets:
  □ Load existing: nifty_5minute.json (207k candles, 2015-2023-02-28)
  □ Load new: kaggle_2023_2025.csv (130k candles, 2023-03-01 to 2025-12-31)
  □ Merge: Sort by timestamp, remove duplicates
  □ Save: nifty_5minute_complete.json
  □ Total: ~337.8k candles, continuous 2015-2026

□ Validate merged data:
  □ npm run wfa 2023-01-01 2025-12-31 (should complete, show 3-year metrics)
  □ npm run backtest 2026-01-01 2026-04-30 (should complete)
```

---

## Day 5: Final Tests + Changelog

```
□ npm test → 34/34 pass ✓
□ npm run backtest 2026-01-01 2026-04-30 → OK
□ npm run wfa 2015-01-01 2026-04-30 → Full 11.3-year metrics
□ npm run wfa 2023-01-01 2025-12-31 → Recent 3-year window (PF ≥ 1.1)

□ Append docs/CHANGELOG.md:
  □ Document what changed
  □ Document what broke (should be 0 items)
  □ Document test results

□ Commit: "Phase 0: Cleanup & Foundation - 5 critical fixes"
```

---

## Key Files to Reference
- **Detailed specs**: `docs/PHASE-0-DETAILED-PLAN.md`
- **Expected changes**: See section-by-section breakdowns above
- **Code snippets**: Exact line numbers + code in PHASE-0-DETAILED-PLAN.md

## Need Help?
- If test fails: Check exact error against PHASE-0-DETAILED-PLAN.md
- If data merge fails: Validate timezone first (sample IST candle at 09:15)
- If WFA fails: Ensure no NaN in OHLCV columns
