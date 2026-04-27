# Codebase Summary: Nifty Options Trader (NAD Sniper v4 — SMC Multi-TF)

Last audited: 2026-04-27

---

## 1. System Overview

Automated Nifty 50 options trading system built on Node.js + Zerodha Kite API.
Buys directional CE/PE options with entries anchored to institutional SMC zones across three timeframes.

- **Primary Goal**: Directional Call/Put buying on Nifty 50 weekly options.
- **Current Version**: v4 — 3-gate SMC Multi-Timeframe Pipeline (15m → 5m → 1m).
- **Mode**: Paper (`TRADING_MODE=paper` in `.env`). Set `LIVE_TRADING_ACK=yes` for real money.
- **Evaluation Interval**: Every 10 seconds.
- **Entry Cutoff**: 14:30 IST. No entries before 09:30 IST.
- **Trade Limit**: 1 trade per day (daily direction lock after first trade).

---

## 2. Directory Structure

```
src/
  core/        — Infrastructure: Kite API client, WebSocket ticker, market data, options chain
  analytics/   — SMC detection, bias, structure, signals, regime, optimizer, backtest
  strategies/  — DirectionalStrategy v4 (the main brain)
  risk/        — RiskManager (circuit breakers, capital limits, position gating)
  execution/   — Lifecycle manager, exit rules, paper monitor, trade logger
  utils/       — Date helpers, math (BSM), logger
config/
  default.json   — Instrument config (lot size=65, tick=0.05, expiry=Tuesday)
  strategies.json — Entry/exit rules, strike selection, indicator params
  risk.json      — Circuit breakers, drawdown limits, position limits
scripts/
  run-backtest.js — Walk-forward backtest against Kite historical candles
```

---

## 3. Core Modules

### Orchestrator (`src/index.js`)
Starts all feeds, runs the evaluation loop, routes through risk, serves the dashboard.
Imports: MarketDataEngine, TickerManager, OptionsChainBuilder, DirectionalStrategy,
RiskManager, TradeLifecycleManager, TradeAnalyzer, RegimeDetector, ParameterOptimizer,
VolumeProfileEngine, KiteAuthenticator, DataCollector.

### Market Data (`src/core/market-data.js`)
Polls Kite REST for Nifty spot, India VIX, options chain. Stores rolling 1-min OHLCV window.

### Ticker (`src/core/kite-ticker.js`)
WebSocket feed from Kite for tick-by-tick Nifty spot and option LTPs.

### Options Chain (`src/core/options-chain.js`)
Builds the live chain, exposes `selectStrike(type, criteria)`, PCR, max pain.

---

## 4. Strategy Pipeline (`src/strategies/directional.js`)

**3-gate pass/fail — all three must clear or the bar is skipped:**

```
Gate 1 (HTF) — 15m bias: must be BULL or BEAR (NONE/RANGE = skip)
Gate 2 (MTF) — 5m institutional zone: FVG or Order Block at current price,
               or a confirmed Liquidity Sweep
Gate 3 (LTF) — 1m trigger: Engulfing candle, Pin bar, or micro Break-of-Structure
               aligned with HTF bias
```

On pass: fires a `BUY` recommendation with structural SL (zone edge ± ATR buffer)
and 80% premium target (+80% on entry price).

**Strike selection (capital-adaptive, overridable on expiry day):**

| Capital     | Strike    | Delta ~  |
|-------------|-----------|----------|
| < ₹20k      | OTM2      | 0.25     |
| ₹20–35k     | OTM1      | 0.35     |
| ₹35–60k     | ATM       | 0.50     |
| > ₹60k      | ITM1      | 0.65     |
| Expiry day  | ITM1 (forced) | 0.65+ |

Expiry day trades are **enabled** (`avoidExpiryDay: false` in strategies.json).
Min DTE: 0.25 on expiry day, 0.5 otherwise.

**Stop loss logic** (`src/execution/exit-rules.js`):
- Structural SL: zone edge + ATR buffer (converted to premium via delta)
- Trailing stop: activates at +25% premium gain, trails at 8%
- Breakeven shield: moves SL to entry at +5% gain
- Hard cutoff: 15:20 IST

---

## 5. Setup Detector (`src/analytics/setup-detector.js`)

Implements the 3-gate logic. Returns `{ setup, direction, stopLoss, target, diagnostics }` or `null`.
Setup types produced: `FVG_ENTRY`, `FVG_REFINED` (1m refinement), `OB_TAP`, `LIQUIDITY_SWEEP`.
No numeric score — binary pass/fail per gate.

> **Note**: `signals.js` (SignalGenerator v2.4, score-based) is still present in analytics/
> but is NOT used by the current DirectionalStrategy. It is legacy from v2.x.

---

## 6. Structure Detector (`src/analytics/structure-detector.js`)

Analyses the multi-TF view (15m/5m/1m candles) for:
- HTF: Swing highs/lows, BoS/ChoCh, bias (BULL/BEAR/NONE), nextOpposingHigh/Low
- MTF: FVGs, Order Blocks, Liquidity Sweeps
- LTF: 1m FVGs, engulf/pin/micro-BoS triggers

---

## 7. Risk Manager (`src/risk/risk-manager.js`)

- **Daily loss limit**: 5% of starting capital → system halt
- **Weekly loss limit**: configurable
- **Consecutive losses**: 3 → cooldown
- **Capital deployment** (dynamic by account size):
  - ≤ ₹20k: max 90% deployed
  - ≤ ₹50k: max 75%
  - > ₹1L: max 50%
- **Max trades/day**: 1
- **Position sizing**: 1% risk per trade; 1-lot fallback for small accounts

---

## 8. Self-Improvement Modules

| Module | File | Purpose |
|--------|------|---------|
| Regime Detector | `analytics/regime-detector.js` | Classifies market state (trend/range/volatile) |
| Trade Analyzer | `analytics/trade-analyzer.js` | Post-trade pattern analysis |
| Parameter Optimizer | `analytics/parameter-optimizer.js` | Suggests config tweaks from trade history |

These run passively in the background; they do not block trade execution.

---

## 9. Pre-Market Engine (`src/analytics/pre-market.js`)

Captures PDH, PDL, Opening Range (first 3 candles) each session.
Feeds into HTF structure for opposing-level caps on targets.

---

## 10. Dashboard (`src/dashboard-server.js`)

HTTP on port 3000, WebSocket on port 3001.
Shows live Nifty spot, VIX, open P&L, signal state, risk status.
Supports runtime mode switching (paper ↔ live) with safety acknowledgment.

---

## 11. Backtest Engine (`src/analytics/backtest.js`)

Walk-forward simulation using Kite historical minute candles.
Options priced via Black-Scholes-Merton with rolling historical vol as IV proxy.
Runs the same DirectionalStrategy pipeline as live (truthful backtest).

Latest result (30-day, ₹1L capital, 2026-04-27): 14 trades, 64.3% WR, PF=1.29, +3.7%.

---

## 12. Operational Commands

```bash
npm start          # Start bot + dashboard
npm run backtest   # Run walk-forward backtest (default 30 days)
node scripts/run-backtest.js --days=N  # Custom window
npm run archive    # Archive logs to telemetry git branch
```

---

## 13. Key Config Locations

| What | File | Key field |
|------|------|-----------|
| Lot size, expiry day | `config/default.json` | `instrument.lotSize`, `weeklyExpiry` |
| Strike mode, exit rules | `config/strategies.json` | `strikeSelection`, `exitRules` |
| Avoidance / expiry gate | `config/strategies.json` | `entryRules.avoidExpiryDay` |
| Capital limits | `config/risk.json` | `circuitBreakers`, `positionLimits` |
| Paper vs live | `.env` | `TRADING_MODE`, `LIVE_TRADING_ACK` |

---

> This summary reflects the system as of 2026-04-27 (v4 SMC Multi-TF). For implementation details, read the `src/` directory directly — this document is a navigation aid, not a specification.
