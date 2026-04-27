# 🛡️ Codebase Summary: Nifty Options Trader (NAD Sniper v3.1)

This document provides a comprehensive overview of the **Option-Trader-Bot-v1** codebase. It is designed to serve as a high-level reference for AI agents and developers to understand the system architecture, logic flow, and key components without scanning every individual file.

---

## 1. System Overview
A high-frequency, automated Nifty 50 options trading system ("The Hybrid Sniper") built with Node.js. It integrates real-time market data from Zerodha's Kite API, applies complex technical and structural analysis (SMC), and executes directional trades (Call/Put buying) with strict risk management.

- **Primary Goal**: Directional Call/Put buying on Nifty 50 weekly options.
- **Trading Mode**: Supports both `PAPER` (Simulation) and `LIVE` (requires manual acknowledgement).
- **Execution Interval**: Evaluation loop runs every 15 seconds.

---

## 2. Directory Structure

- `src/`: Main source code.
  - `core/`: Fundamental infrastructure (API client, market data engine, options chain builder).
  - `analytics/`: Technical analysis, indicators, regime detection, and signal generation.
  - `strategies/`: High-level trading logic (e.g., Directional Strategy).
  - `risk/`: Risk management gatekeepers and circuit breakers.
  - `execution/`: Order placement, trade logger, and lifecycle management.
  - `auth/`: Automated login and session management (Puppeteer + TOTP).
  - `utils/`: Helper functions (logging, date/time formatting, etc.).
- `config/`: JSON configuration files for strategy, risk, and system defaults.
- `dashboard/`: Static frontend files for the monitoring dashboard.
- `scripts/`: Utility scripts for backtesting, data downloading, and maintenance.
- `tests/`: Automated test suite.
- `logs/`: Application and trade logs.

---

## 3. Core Modules & Component Logic

### 🚀 Orchestrator (`src/index.js`)
The central brain that ties everything together.
- Initializes all core modules.
- Manages the main `_evaluationLoop` (triggered every 15s).
- Handles mode switching (`paper` vs `live`).
- Broadcasts real-time state updates to the dashboard via WebSockets.
- Implements end-of-day (EOD) analysis and parameter optimization.

### 📊 Data Engine (`src/core/`)
- **`kite-client.js`**: Wrapper for `kiteconnect`. Handles API requests (orders, quotes, historical data).
- **`kite-ticker.js`**: Manages WebSocket connection to Kite Ticker for live LTP updates.
- **`market-data.js`**: Aggregates spot prices, VIX, and candle data. Maintains historical buffers.
- **`options-chain.js`**: Fetches and builds the options chain. Calculates Greeks, PCR (Put-Call Ratio), and Max Pain.

### 🧠 Analytics & Signal Intelligence (`src/analytics/`)
- **`indicators.js`**: Calculates EMA, Supertrend, RSI, MACD, VWAP, and ATR.
- **`signals.js`**: Scores signals based on technical indicators and volume.
- **`structure-detector.js`**: Detects SMC (Smart Money Concepts) like Order Blocks, Fair Value Gaps (FVG), and Market Structure Breaks (MSB).
- **`regime-detector.js`**: Classifies market state (Trending, Sideways, Volatile) and adjusts thresholds.
- **`bias-engine.js` / `fii-scraper.js`**: Tracks FII/DII data to determine macro institutional bias.
- **`trade-analyzer.js`**: Uses historical trade data to learn which hours or VIX conditions lead to losses (Learned Avoidance).

### 🛡️ Risk & Safety (`src/risk/`)
- **`risk-manager.js`**: The final gate for every trade.
  - **Circuit Breakers**: Max daily loss (5%), max weekly loss, max consecutive losses.
  - **Position Limits**: Max concurrent positions (3), max trades per day (1 for live, more for paper).
  - **Capital Gate**: Dynamic position sizing (Kelly Criterion) and capital deployment limits.
  - **VIX Halt**: Prevents trading if India VIX exceeds a safety threshold.

### ⚡ Execution & Lifecycle (`src/execution/`)
- **`lifecycle-manager.js`**: Tracks open trades, monitors SL/TP, and manages exits (Market/GTT).
- **`trade-logger.js`**: Persists all trades (entries, exits, PnL) for post-mortem analysis.
- **`data-collector.js`**: Records "heartbeat" data (market snapshots at every eval) for future backtesting.

---

## 4. Monitoring & Interaction
- **Dashboard**: A web-based UI (`http://localhost:3000`) showing:
  - Real-time Price/VIX charts.
  - Signal conviction scores and SMC zones.
  - Active positions and daily PnL.
  - Options Chain with PCR/Max Pain visualization.
- **WebSocket**: Real-time stream on port `3001` for instantaneous updates.
- **Auto-Login**: `src/auth/auto-login.js` uses Puppeteer to bypass manual login via TOTP if the session expires.

---

## 5. Technology Stack
- **Runtime**: Node.js (ES Modules).
- **APIs**: KiteConnect (Zerodha).
- **Storage**: JSON-based logs and caches (local filesystem).
- **Indicators**: `technicalindicators` library + custom SMC logic.
- **UI**: Vanilla JS + Lightweight Charts (frontend) + Express (backend).

---

## 6. Key Strategy Rules (NAD Sniper v3.1)
- **Time Cutoff**: No new trades after 14:45 IST.
- **Expiry Protection**: No fresh option buys on expiry day (theta risk).
- **Session Lockout**: Stops trading after 3 consecutive losses in a session.
- **ITM Preference**: Switches to Deep ITM (ATM ± 100) for "A+ setups" (Score ≥ 9) to maximize Delta.
- **Macro Veto**: Trade signals are penalized if they oppose the FII macro sentiment.

---
> [!NOTE]
> This summary represents the system state as of April 2026. For specific implementation details, refer to the corresponding files in the `src/` directory.
