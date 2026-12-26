# Nifty Options Trading Bot — Claude Context

## ⚠️ MANDATORY: Session Protocol
1. **Read `docs/CHANGELOG.md` FIRST** — contains what changed recently, what broke, and what's pending
2. **Run `npm test` before AND after changes** — baseline and regression check
3. **Append to `docs/CHANGELOG.md`** at the end of every session — document what changed, why, and what broke
4. **Never extend an interface without updating ALL consumers** — grep for the function name across the codebase
5. **Current version**: NAD Sniper v4.3 | Test suite: 350 tests; 10 fail in a fresh clone because gitignored config/data files are missing (as of 2026-12-26)

## Dev Commands
- `npm run dashboard` — offline demo dashboard (no Kite creds, port 3000/3001, synthetic events)
- `npm start` — live bot (requires `.env` Kite creds, market hours only)
- `npm test` — runs `tests/*.test.js` via Node's built-in test runner
- `npm run backtest` — CLI backtest via `scripts/run-backtest.js`
- `npm run wfa` — Walk-Forward Analysis (requires `data_bank/nifty_1m_*.csv`)
- `npm run pretrain-q` — Pre-train Q-Learning agent from trade history

## Architecture Gotchas
- `src/dashboard-server.js` only exports `startDashboard(system)` — running it directly is a no-op; use `scripts/dashboard-demo.js` as entry point
- Dashboard is a single self-contained file: `dashboard/index.html` (React 18 + Babel standalone, no bundler); `dashboard/app.js` was deleted — do not recreate it
- WebSocket: HTTP on port 3000, WS on port 3001 (`WS_PORT = 3001` in index.html)

## Dashboard WS Events
- Bot broadcasts `CE/PE` (uppercase) with `price` field; dashboard chain shape uses `ce/pe` (lowercase) with `ltp` — always normalize via `normChain()` in index.html
- WS race: `connectWS()` runs before React mounts; fix pattern is `window.__ws = ws` + check `readyState === 1` inside the App `useEffect` after adding the event listener
- Mode toggles must POST to `/api/mode` with `{mode:'paper'|'live'}` to reach the bot, not just update React state
- **Full event list handled by dashboard**: `init`, `price`/`price-update`, `vix`, `signal`, `regime`, `chain`, `risk-check`, `mode-change`, `log`, `candle-update`, `candle-closed`, `analysis`, `paper-trade`/`trade-executed`/`trade-entry`, `paper-position-update`/`order-status-update`, `paper-trade-closed`/`trade-liquidated`/`trade-closed`/`trade-exit`, `trade-rejected`, `trade-avoided`, `trade-error`

## Dashboard Data Binding Rules
- **Never hardcode values** in sub-components (Ribbon, Pipeline, PnlHero, ControlsDrawer) — always accept live data via props and fall back to synthetic/default values with `??` or `||`
- **State variables for live data**: `liveSignal`, `liveRegime`, `liveRisk`, `liveChain`, `liveCandle`, `liveCandles`, `liveAnalysis`, `liveHealth`, `liveStrategyConfig` — all seeded from `init` event and updated by per-event handlers
- **Drift timers** (spot/vix/position LTP) are guarded by `wsConnected && sectorId === 'nifty'` to avoid fighting real WS data
- **`getSystemState()`** in `src/index.js` must include `systemHealth`, `strategyConfig`, and `strategyName` fields for dashboard consumption
- **Bot status auto-sync**: `risk-check` handler auto-sets `botStatus` to `'halted'` or `'cooldown'` when `liveRisk.halted` or `liveRisk.cooldownActive` is true
