# 🛡️ Codebase Summary: Nifty Options Trader (NAD Sniper v3.2)

This document provides a comprehensive overview of the **Option-Trader-Bot-v1** codebase. It is designed to serve as a high-level reference for AI agents and developers to understand the system architecture, logic flow, and key components.

---

## 1. System Overview
A high-frequency, automated Nifty 50 options trading system ("The Hybrid Sniper") built with Node.js. It integrates real-time market data from Zerodha's Kite API, applies complex technical and structural analysis (SMC), and executes directional trades with strict risk management.

- **Primary Goal**: Directional Call/Put buying on Nifty 50 weekly options.
- **v3.2 Focus**: Institutional Synergy (FII/PRO vs Retail) and Multi-TF Refinement (5m → 1m).
- **Execution Interval**: Evaluation loop runs every 10-15 seconds.

---

## 2. Directory Structure

- `src/`: Main source code.
  - `core/`: Infrastructure (API client, ticker, market data, options chain).
  - `analytics/`: SMC detection, bias engine, regime detector, and scoring.
  - `risk/`: Gatekeepers with environment-based overrides.
  - `execution/`: Order execution, lifecycle management, and trade logging.
- `dashboard/`: Real-time monitoring UI (WebSocket-driven).
- `scripts/`: Maintenance scripts, including `archive-logs.js` for telemetry.

---

## 3. Core Modules & Strategy Logic

### 🧠 Institutional Synergy (`src/analytics/fii-scraper.js`)
Upgraded in v3.1 to comparative analysis. It doesn't just look at FII bias, but compares **FII**, **PRO**, and **Retail** net positions. High conviction exists when FII and PRO are aligned and Retail is on the opposite side.

### 🎯 SMC Refinement (`src/analytics/setup-detector.js`)
Implemented in v3.2. Uses a layered entry approach:
- **Anchor (5m)**: Identifies institutional zones (FVG/Order Blocks).
- **Refinement (1m)**: Searches for nested 1-minute FVGs or triggers inside the 5m zone for precision entry.
- **Bias Tie-Breaker**: HTF (15m) bias is used as a conviction factor (score) rather than a strict trade blocker.

### 📊 Real-Time Dashboard (`dashboard/app.js`)
- **Tick-by-Tick**: Charts (1m, 5m, 15m) update instantly on every price tick.
- **Live PnL**: Option prices are streamed in real-time, updating PnL and ROI % on every tick.
- **Interactive**: Allows runtime mode switching (Paper/Live) with safety acknowledgments.

### 🛡️ Risk Management (`src/risk/risk-manager.js`)
- **Flexible Limits**: Supports overrides via `.env` for `MAX_CONCURRENT_POSITIONS` and `MAX_TRADES_PER_DAY`.
- **Circuit Breakers**: Strict daily loss limits (5%) and consecutive loss lockout.

---

## 4. Operational Commands
- `npm start`: Launch the trading bot and dashboard server.
- `npm run archive`: Archive logs and telemetry data to the `telemetry` git branch.
- `npm run backtest`: Run historical simulations.

---

## 5. Key Strategy Rules (NAD Sniper v3.2)
- **Wait for Tap**: No trade unless price taps a 5m/1m institutional zone.
- **Bias Score**: Signal score must meet a threshold (default 7/10) to trigger.
- **Time Cutoff**: No new trades after 14:45 IST.
- **Safety**: Requires `LIVE_TRADING_ACK` in `.env` to enable real money trading.

---
> [!NOTE]
> This summary represents the system state as of April 2026 (v3.2). For specific implementation details, refer to the `src/` directory.
