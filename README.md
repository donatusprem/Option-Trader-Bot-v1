# Technical Specification: Adaptive Options Trading Bot

## 1. Project Overview
This project aims to build a fully automated trading system that utilizes Deep Reinforcement Learning (DRL) to trade options. The system is designed to adapt to shifting market regimes (bull, bear, sideways) and optimize its entry/exit strategies based on real-time feedback.

---

## 2. System Architecture
The system follows a modular "Three-Tier" architecture to ensure stability and separation of concerns.

### A. Data Engine (The Senses)
*   **Real-time Ingestion:** Connects to WebSocket APIs for live price action.
*   **Options Chain Processing:** Calculates/fetches Greeks (Delta, Gamma, Theta, Vega) and Implied Volatility (IV).
*   **Indicators:** Computes technical overlays (RSI, MACD, Volume Profile, VIX Correlation).

### B. Strategy Brain (The Intelligence)
*   **Core Model:** Reinforcement Learning agent (PPO or SAC algorithm).
*   **State Space:** Current price, IV Rank, Greeks, time to expiry, and account equity.
*   **Action Space:** 
    *   `0`: Neutral/Close Position
    *   `1`: Long Call / Debit Spread
    *   `2`: Long Put / Debit Spread
    *   `3`: Short Put / Iron Condor (Premium Selling)
*   **Self-Adaptation:** Weekly "Online Retraining" loops where the model fine-tunes its weights based on the previous 5 days of market volatility.

### C. Execution & Risk Layer (The Guardrails)
*   **Order Management:** Handles multi-leg execution to ensure spreads are filled "atomically."
*   **The "Circuit Breaker":** Hard-coded overrides that kill the bot if:
    *   Daily drawdown exceeds **X%**.
    *   The Bid-Ask spread of an option is wider than **Y%** (Liquidity filter).
    *   Internet latency exceeds **Z** milliseconds.

---

## 3. The Adaptation Logic
To ensure the bot doesn't become obsolete when market conditions change, the following logic is implemented:

| Market Regime | Detection Metric | Bot Behavior Shift |
| :--- | :--- | :--- |
| **High Volatility** | VIX > 25 / ATR Spiking | Shift to **Premium Selling** (Shorting IV). |
| **Trending Bull** | Price > 200 SMA & 50 SMA | Shift to **Directional Long Calls**. |
| **Choppy / Sideways** | Low ADX Indicator | Shift to **Iron Condors / Mean Reversion**. |

---

## 4. Critical Pillars for Deployment

### 1. Backtesting & Paper Trading
*   **Phase 1:** Backtest using historical 1-minute options data (including Greeks).
*   **Phase 2:** Minimum 30 days of "Paper Trading" (Simulated execution) to calculate **Slippage** (the difference between theoretical and actual fill prices).

### 2. Infrastructure
*   **Hosting:** Deploy via **Docker** on a Cloud VPS (AWS/DigitalOcean).
*   **Database:** TimescaleDB or InfluxDB to log every decision the AI makes for post-mortem analysis.
*   **Alerting:** Integration with Telegram/Discord API to send "Trade Opened/Closed" notifications to the user's phone.

---

## 5. Technology Stack
*   **Language:** Python 3.10+
*   **ML Framework:** `Stable-Baselines3` (RL), `PyTorch`
*   **Data Providers:** `Polygon.io` or `ThetaData`
*   **Brokerage API:** `Alpaca-py` or `IB_insync` (Interactive Brokers)
*   **Environment:** `Gymnasium` (Standard for RL environments)

---

## 6. Safety & Risk Disclaimer
**High Risk:** Trading options involves significant risk. This bot is an experimental tool. 
1. **Never** trade with money you cannot afford to lose.
2. **Never** bypass the Risk Controller layer.
3. **Black Swan Events:** AI models are trained on historical data; they cannot predict unprecedented market crashes or "Flash Crashes."

---

## 7. Development Roadmap
- [ ] **Step 1:** Establish API connection and fetch live Options Chains.
- [ ] **Step 2:** Build the `Gymnasium` environment for the AI to "play" in.
- [ ] **Step 3:** Run 10,000+ episodes of training in a historical simulator.
- [ ] **Step 4:** Implement the "Kill Switch" and Risk Management logic.
- [ ] **Step 5:** Deploy to Paper Trading for 1 month.
- [ ] **Step 6:** Live deployment with small "micro-lot" positions.

---

## 8. CLI Flags & Environment Variables

| Variable / Flag | Where | Effect |
| :--- | :--- | :--- |
| `LOG_SILENT=1` | env var | Suppresses **all** console log output. File transports (error.log, combined.log, trades.log) are also silenced. Useful during WFA batch runs to avoid terminal spam. |
| `--silent` | CLI arg to `node src/index.js` | Same effect as `LOG_SILENT=1`. Example: `node src/index.js --silent` |
| `TRADING_MODE=live` | env var | Switches the bot from paper simulation to live order execution. Requires `LIVE_TRADING_ACK` to also be set. |
| `PAPER_CAPITAL=<amount>` | env var | Override the starting capital for paper trading (default: ₹12,000). Example: `PAPER_CAPITAL=50000`. |
| `LIVE_TRADING_ACK=I_UNDERSTAND_OPTIONS_RISK` | env var | Security acknowledgement required before live trades are executed. Must be set explicitly. |
| `WEBHOOK_URL=<url>` | env var | If set, the bot will POST trade events (open/close) as JSON to this URL (e.g. Telegram bot webhook). |
