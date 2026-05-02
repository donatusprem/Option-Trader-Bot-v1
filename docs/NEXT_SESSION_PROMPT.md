# Next Session Prompt — Copy & Paste This

```
I'm continuing work on the NAD Sniper v4.3 Nifty Options Trading Bot.

## Mandatory First Steps
1. Read @CLAUDE.md for architecture rules and session protocol
2. Read @docs/CHANGELOG.md for what changed recently, what broke, and what's pending
3. Run `npm test` to verify baseline (should be 30/30 pass)

## Context
Last session (2026-05-01) was a full code audit that fixed 13 issues:
- VIX spike exit threshold was too sensitive (3% → 10%)
- Q-Learning VWAP/SMC features were dead in production (now populated)
- SMC swingLength was 1 (noise) → 3 (filtered)
- BREAKOUT regime was excluded from trading (now included)
- VWAP session reset had a locale-dependent bug (now fixed)
- verticalSpread was enabled in config, shadowing directional strategy (now disabled)
- RegimeDetector was duplicated between orchestrator and strategy (now shared)
- Deleted 376-line dead signals.js, removed dead _calcTrendStrength
- Created missing WFA aggregator module (6 tests), fixed paper-monitor tests
- Test suite went from 21/25 → 30/30 pass

## What Needs To Happen Next (Priority Order)

### 1. Execute Walk-Forward Analysis (WFA)
The WFA infrastructure was built in the 2026-04-30 session but NEVER run.
- `scripts/build-5m-bank.js` — pre-aggregates 1m CSV data to 5m candles
- `scripts/run-wfa.js` — orchestrates rolling 6mo IS / 1mo OOS backtests
- `scripts/wfa-worker.js` — parallel parameter evaluation
- **First**: Check if `data_bank/nifty_1m_*.csv` files exist. If not, we need to fetch historical data via Kite API.
- **Goal**: Validate that the SMC/VWAP parameters produce positive WFOE (Walk-Forward Optimization Efficiency) across market regimes.

### 2. Pre-train Q-Learning Agent
- `scripts/pretrain-q.js` exists but the Q-table is likely empty
- Needs WFA results to know which parameter set to pre-train against
- **Goal**: Bootstrap the Q-agent with 50+ trade trajectories so it doesn't random-walk the first live session

### 3. smcDistPct in Q-Learning (Still TODO)
- `lifecycle-manager.js` now populates `vwapDistPct` but `smcDistPct` is hardcoded to 0
- Needs: track the current spot distance to the nearest unmitigated SMC zone (FVG/OB) from the StructureDetector
- This requires passing the StructureDetector state into the lifecycle manager, or computing it from marketData

### 4. End-to-End Paper Mode Verification
- Start the bot in paper mode: `TRADING_MODE=paper npm start`
- Verify the full pipeline: regime detection → structure analysis → setup composition → strike selection → exit management
- Check that the "Setup Heartbeat" logs show sensible rejection reasons
- Confirm dashboard WebSocket connectivity on port 3001

## Rules For This Session
- Run `npm test` before and after changes
- Append to docs/CHANGELOG.md when done
- If you extend any interface, grep for ALL consumers and update them
- Don't create new files without checking if similar functionality already exists
```
