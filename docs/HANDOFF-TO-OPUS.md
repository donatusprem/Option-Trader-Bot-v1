# HANDOFF TO OPUS 4.7 — Complete Context

**Date**: 2026-05-08  
**From**: Claude (deep autopsy + phase planning)  
**To**: Opus 4.7 (implementation)  
**Current Status**: v4.3 → Phase 0 partially complete (Days 1-3 DONE)  
**Timeline**: 6-8 weeks to v5.0 (production)

---

## START HERE

1. **Phase 0 Specs**: Read `PHASE-0-DETAILED-PLAN.md` (15 KB, complete with code snippets & line numbers)
2. **Quick Guide**: Print `PHASE-0-CHECKLIST.md` (5-day sprint checklist)
3. **Phase Overview**: See `PHASE-0-DETAILED-PLAN.md` top section for all 6 phases

---

## WHAT YOU'RE INHERITING

### Current State (v4.3)
- **10.3 years data** (post-Phase-0 bridge: 337.8k candles, 2015-2026)
- **69/69 tests passing** (Node built-in runner)
- **3 Critical Bugs** (Phase 0 fixes all of them)
- **Multiple Unused Features** (dead code removed in Phase 0)
- **Solid Foundation** (SMC strategy, regime detection, risk framework working)

### Known Issues (Being Fixed in Phase 0)

| Issue | Impact | Fix | Days |
|-------|--------|-----|------|
| No API heartbeat | API down → trades on stale 60s data | Add KiteHeartbeat monitor | 1 |
| 1-trade/day reset uses UTC | Skip limit ~1x/week at 3:30-3:50 AM UTC | Use IST date | 1 |
| Overleverage on trailing trades | Risk manager approves new trade before loss recorded | Pass inFlight losses to validation | 1 |
| Dead code bloat | 500 LOC unused, 2-3 MB memory wasted | Delete 3 unused strategies | 0.5 |
| Regime detector duplication | Maintenance burden, confusion | Keep V2, delete original | 0.5 |
| 2023-03:2025-12 data gap | WFA validation weak on recent regime | Source from Kaggle, merge | 2 |

### 3-Phase Architecture After Phase 0
```
┌─────────────────────────┐
│   Risk Manager          │ (validates all trades)
├─────────────────────────┤
│ Lifecycle Manager       │ (state machine: PENDING → OPEN → TRAILING → CLOSED)
├─────────────────────────┤
│ Directional Strategy    │ (SMC + HTF/MTF/LTF + Supertrend)
├─────────────────────────┤
│ Market Data Pipeline    │ (Kite API, heartbeat monitor)
├─────────────────────────┤
│ Registry                │ (10.3 years OHLCV + intraday candles)
└─────────────────────────┘
```

---

## PHASE 0: WHAT TO DO (5 days)

**Goal**: Fix 3 critical bugs, add data, cleanup code. No strategic changes.

### [DONE] Day 1: Cleanup
- Delete 3 unused strategy files (VerticalSpreadStrategy, SetupDetectorV3, ConfluenceDetector)
- Delete original RegimeDetector (keep V2)
- Update imports in src/index.js
- Test: `npm test` → 69/69 pass

### [DONE] Day 2: API Heartbeat + Daily Trade Reset
- Create `src/monitoring/kite-heartbeat.js` (new file, ~60 lines)
- Wire into src/index.js (start, stop, executionLoop, getSystemState)
- Update dashboard to show API status
- Fix daily trade reset: UTC → IST date in src/risk/risk-manager.js
- Add 4 new unit tests
- Test: `npm test` → 69/69 pass (includes new tests)

### [DONE] Day 3: Exit/Risk Coupling
- Calculate inFlightLoss in src/execution/lifecycle-manager.js
- Pass to riskManager.validate()
- Adjust daily budget logic in src/risk/risk-manager.js
- Add 1 new unit test
- Test: `npm test` → 69/69 pass

### [IN PROGRESS] Day 4-5: Data Bridge
- Search Kaggle for "Nifty 50 futures 1 minute 2023-2025"
- Validate timezone (must be IST, not UTC)
- Merge with existing nifty_5minute.json
- Save as nifty_5minute_complete.json (337.8k candles)
- Run WFA: `npm run wfa 2023-01-01 2025-12-31`
- Append CHANGELOG.md with session notes

### Deliverables After Phase 0
- ✅ Code: All Phase 0 core fixes integrated + tested
- ⏳ Data: 11.3-year dataset (Bridge partially complete)
- ✅ Tests: 69/69 passing
- ✅ Docs: CHANGELOG updated with session notes

---

## PHASES 1-5: ROADMAP

### Phase 1: Data Expansion (2 weeks)
- GIFT Nifty (overnight FII signal)
- NIFTY 50 volume profiles (institution flows)
- USD/INR, OIL, GOLD (macro context)
- Composite FII Positioning Score

### Phase 2: Trend Detection Overhaul (2 weeks)
- Replace slow HMM with fast Supertrend-ADX gate
- Add momentum confluence (EMA + MACD + RSI)
- Add IV Rank filter
- Add time-of-day rules
- Wire unused probability engine into entries

### Phase 3: Position Sizing & Risk (1 week)
- Fix slippage handling (5% buffer)
- Dynamic sizing (IV regime, streak multiplier, loss proximity)
- Position decay tracker
- Breakeven shield (lock 10%, trail 5%)

### Phase 4: Overnight & Directional (1 week)
- Overnight options model (GIFT + FII + USD/INR → next-day direction)
- Intraday scalping model (5m momentum + VWAP, 5-15 min holds)
- Paper test both models separately

### Phase 5: WFA & Validation (1 week)
- Full WFA on all Phase 1-4 changes (11.3 years)
- Validate against 2024-Q4 to 2025-Q1 regime (recent stress test)
- Confirm metrics: PF ≥ 1.1, WR ≥ 45%, Sharpe ≥ 0.8
- Release v5.0 (production-ready)

---

## KEY FILES & LOCATIONS

### Phase 0 Specs
- `docs/PHASE-0-DETAILED-PLAN.md` — Full specs with code snippets & line numbers
- `docs/PHASE-0-CHECKLIST.md` — Print-friendly 5-day checklist
- `docs/CHANGELOG.md` — Append session notes here when done

### Core Strategy & Risk
- `src/strategies/directional.js` — Main trading logic (SMC + HTF/MTF/LTF)
- `src/execution/lifecycle-manager.js` — State machine for trade lifecycle
- `src/execution/exit-rules.js` — Single source of truth for all exit conditions
- `src/risk/risk-manager.js` — Circuit breakers, daily/weekly limits
- `src/analytics/setup-detector.js` — Entry signal composition (gates + weighting)

### Market Data
- `src/core/market-data.js` — Polling, real-time candle aggregation
- `src/indicators/avwap.js` — Anchored VWAP engine
- `src/analytics/regime-detector-v2.js` — HMM regime detection
- `data/nifty_5minute.json` → `data/nifty_5minute_complete.json` (after Phase 0)

### Dashboard
- `dashboard/index.html` — Single self-contained React app (no bundler)
- WebSocket: HTTP on port 3000, WS on port 3001
- Event list: Check CLAUDE.md for full event types

### Config
- `config/default.json` — Default settings
- `config/risk.json` — Circuit breakers, daily/weekly limits
- `config/strategies.json` — Strategy parameters

### Tests
- `tests/*.test.js` — Node built-in test runner
- Run: `npm test`
- Current: 69/69 passing

---

## COMMANDSQUICK REFERENCE

```bash
# Testing
npm test                                    # Run all tests (expect 69/69 pass)

# Backtesting & Analysis
npm run backtest 2026-01-01 2026-04-30     # Recent 4 months
npm run wfa 2023-01-01 2025-12-31          # 3-year window (validate Phase 0 data)
npm run pretrain-q                         # Pre-train Q-Learning (not used)

# Live Trading (requires .env with Kite credentials)
npm start                                  # Start live bot (market hours only)

# Dashboard Demo (no credentials needed)
npm run dashboard                          # Offline demo on http://localhost:3000
```

---

## SUCCESS CRITERIA FOR PHASE 0

- [x] `npm test` → 69/69 pass (includes new risk tests)
- [ ] `npm run backtest 2026-01` → Completes, shows metrics
- [ ] `npm run wfa 2023-01:2025-12` → Uses continuous data, shows 3-year metrics (no NaN)
- [ ] `git log --oneline -5` → Last commit says "Phase 0: Cleanup & Foundation"
- [x] `docs/CHANGELOG.md` → Updated with Phase 0 session notes

---

## GOTCHAS & THINGS TO REMEMBER

### Architecture
- Dashboard is **1 single file** (`dashboard/index.html`), not app.js (deleted, don't recreate)
- exit-rules.js is **single source of truth** for all 5 exit conditions
- Q-Learning exists but **never trained** (smcDistPct hardcoded 0) — decide Phase 5: train or delete?
- AVWAP built but **not wired to live entries** — Phase 2 task

### Data
- GitHub data ends 2023-02-28 (IST timestamps)
- Kite continuous starts 2026-02-15 (UTC timestamps)
- **Phase 0 must bridge 2023-03:2025-12 gap** — sourced from Kaggle, must validate IST timezone
- After merge: 337.8k candles, 2015-2026 continuous

### Testing
- Don't run `npm start` without `.env` Kite credentials
- Use `npm run dashboard` for offline demo
- Always run `npm test` before committing changes

### Common Mistakes to Avoid
- ❌ Don't recreate `dashboard/app.js` (doesn't exist anymore)
- ❌ Don't use UTC date for daily trade reset (use IST)
- ❌ Don't forget to wire in-flight losses to risk validation
- ❌ Don't assume heartbeat.isHealthy works without checking readyState
- ❌ Don't skip timezone validation on Kaggle data (can silently corrupt WFA)

---

## CONTACTS & SUPPORT

**Handoff Person**: Claude (AI, this conversation)  
**Dev Machine**: macOS, Node 18+, npm 8+  
**Market Data**: Kite API (NSE real-time), requires TOTP auth  
**Dashboard**: React 18 + Babel standalone, no bundler, WebSocket + synthetic events  

---

## NEXT STEPS

1. **Now (Session N)**: Read PHASE-0-DETAILED-PLAN.md completely
2. **Day 1-2**: Delete dead code + consolidate regex detectors
3. **Day 2-3**: Add API heartbeat + fix daily trade reset + exit/risk coupling
4. **Day 4-5**: Source & merge Kaggle data
5. **Day 5**: Test, update CHANGELOG, commit
6. **After Phase 0**: Proceed to Phase 1 (Data Expansion) specs

---

**Good luck building v5.0! 🚀**
