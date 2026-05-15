# Test Coverage Progress Tracker

Track the state of test coverage improvements across multiple sessions.
Update the Status column and Session Notes after each session.

---

## Quick Stats

| Session | Date       | Tests Pass / Total | New Files Added | Notes |
|---------|------------|--------------------|-----------------|-------|
| 1       | 2026-05-15 | 375 / 378          | 9 new files     | Baseline 211 → 375. 3 pre-existing failures unrelated to coverage work. |

---

## Coverage Status by Module

| Priority | Module (Source File) | Est. Coverage Before | Est. Coverage After | Test File | Status |
|----------|----------------------|----------------------|---------------------|-----------|--------|
| P1 | `src/execution/exit-rules.js` | ~26% | ~90% | `tests/exit-rules.test.js` | ✅ Done (22 tests) |
| P1 | `src/execution/lifecycle-manager.js` | ~12% | ~12% | — | ⬜ Not started |
| P1 | `src/strategies/directional.js` | ~2% | ~2% | — | ⬜ Not started |
| P2 | `src/analytics/structure-detector.js` | 0% | ~75% | `tests/structure-detector.test.js` | ✅ Done (23 tests) |
| P2 | `src/analytics/regime-detector-v2.js` | 0% | ~70% | `tests/regime-detector.test.js` | ✅ Done (22 tests) |
| P2 | `src/analytics/bias-engine.js` | 0% | ~95% | `tests/bias-engine.test.js` | ✅ Done (17 tests) |
| P2 | `src/analytics/pre-market.js` | 0% | ~85% | `tests/pre-market.test.js` | ✅ Done (16 tests) |
| P3 | `src/utils/date-utils.js` | 0% | ~80% | `tests/date-utils.test.js` | ✅ Done (20 tests) |
| P3 | `src/execution/trade-logger.js` | 0% | ~90% | `tests/trade-logger.test.js` | ✅ Done (14 tests) |
| P3 | `src/analytics/trade-analyzer.js` | 0% | ~85% | `tests/trade-analyzer.test.js` | ✅ Done (18 tests) |
| P4 | `src/risk/risk-manager.js` | ~43% | ~85% | `tests/risk-manager.test.js` | ✅ Expanded (+5 tests) |

---

## Remaining Work

### P1 — Still Untested (Highest Risk)

#### `src/execution/lifecycle-manager.js` (376 LOC, ~12% covered)
Full state machine untested. Functions/scenarios to cover:
- [ ] PENDING → OPEN → TRAILING → CLOSED full transition
- [ ] EXIT_PENDING state: re-entrancy guard
- [ ] Stop-loss triggered before target
- [ ] `onTick()` called while EXIT_PENDING (idempotent guard)

#### `src/strategies/directional.js` (1,296 LOC, ~2% covered)
Central strategy, effectively untested. Functions to cover:
- [ ] `_riskStateMultipliers()` — direct unit tests
- [ ] `_fiiCompositeFromFii()` — FII composite score
- [ ] `evaluate()` — null when regime gate rejects
- [ ] `evaluate()` — null when RiskManager circuit-breaker fires
- [ ] Strike selection: OTM2 default, OTM1 under high confluence
- [ ] Position sizing: lot size respects `maxCapitalPerTrade`

### P4 — Regression Tests for Known Bugs

- [ ] **VWAP Volume Source Bug** (`src/indicators/vwap.js`): add test asserting VWAP diverges from TWAP when volume is non-uniform
- [ ] **CSV Parser NaN/Header Guard** (`src/analytics/backtest-v5.js`): malformed-row protection

---

## Pre-existing Test Failures (NOT our regressions)

These 3 tests were failing before coverage work began and remain unrelated:

| Test # | Name | File | Root Cause |
|--------|------|------|------------|
| 22 | `_loadFutures returns a Map keyed by ISO timestamp string` | backtest tests | Data format issue |
| 23 | `V5 run on 1 day of 2026 produces non-zero volume-profile volume` | backtest tests | Volume data not loaded |
| 26 | `V5 seeds session/pdh/pdl AVWAP anchors after first day rolls` | backtest tests | AVWAP anchor timing |

---

## Key Gotchas Discovered During Implementation

1. **`computePDHPDL` requires `candles.length >= 20`**: Tests must supply at least 20 candles or it short-circuits to zeros.
2. **`captureOpeningRange` uses `getHours()` (local time)**: UTC timestamp strings like `'2026-05-15T03:45:00Z'` (IST 09:15 in UTC) give `getHours()=3` on a UTC server. Use `'2026-05-15T09:15:00Z'` (UTC 09:15) so `getHours()=9` passes the OR window filter.
3. **`findOrderBlocks` loop guard `i < length-3`**: OB at index N, move at N+1..N+3 requires at least one trailing candle so the loop reaches `i = N+1`.
4. **`TradeLogger` ID collision**: Rapid `logEntry()` calls in the same millisecond get the same `T${Date.now()}` ID. Use distinct IDs or inject trades directly via `logger.trades = [...]`.
5. **ATR-dependent OB/FVG filters**: `findOrderBlocks` requires `maxBody >= 1.5 * ATR` and `moveRange >= 2.5 * ATR`. Use narrow-range base candles (range≈3) to keep ATR low enough that move candle bodies pass the filter.

---

## Session Notes

### Session 1 — 2026-05-15
- Analyzed full codebase: ~13,400 LOC source vs ~2,600 LOC tests
- Created 9 new test files covering P1 exit-rules, P2 structure/regime/bias/pre-market, P3 date-utils/trade-logger/trade-analyzer
- Expanded risk-manager.test.js with 5 new tests (weekly limit, concurrent positions, streak cooldown, closePosition tracking)
- Discovered and fixed: OR timestamp UTC→local issue, 20-candle minimum for PDH/PDL, OB loop boundary off-by-one, ID collision in TradeLogger, ATR threshold for OB bodies
- Final result: 375/378 pass (3 pre-existing failures unchanged)
- Branch: `claude/analyze-test-coverage-dCzlF`

---

## How to Continue in a New Session

1. `npm test` — verify baseline (should be 375/378 or better)
2. Pick the highest-priority unchecked item from "Remaining Work"
3. Read the source file first, then write tests, then verify with `npm test`
4. Update this table and the Session Notes after each session
5. Commit and push to branch `claude/analyze-test-coverage-dCzlF`
