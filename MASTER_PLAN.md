# 🛡️ Nifty Options Trader — MASTER PLAN & STRATEGY LOG

This document serves as the "Source of Truth" for the bot's logic, signal architecture, and historical revisions. Refer to this before any major modifications.

## 1. System Overview: "The Hybrid Sniper"
A high-frequency Nifty options trading system designed to balance aggressive intraday scalping with multi-day trend riding.

*   **Mode**: PAPER (Simulation) / LIVE (Requires Security Acknowledgment)
*   **Target Asset**: NIFTY 50 (Weekly Options)
*   **Evaluation Frequency**: 15 Seconds (Real-time monitoring)
*   **Timezone**: IST (Asia/Kolkata) — Forced in Dashboard and Logs

---

## 2. Core Strategy Logic (v2.2.1)

### A. Signal Generation (The "Textbook" Foundation)
The system aggregates technical indicators into a single conviction score:
*   **Trend**: EMA (9/21 Crossover) & Supertrend (10,3).
*   **Momentum**: MACD (Standard) & RSI (55/45 thresholds).
*   **Institutional Baseline**: VWAP (Rejections/Breaks).
*   **Smart Money (OI Buildup)**: 
    *   **Long Buildup**: Price ↑ OI ↑ (Strong Bullish)
    *   **Short Build**: Price ↓ OI ↑ (Strong Bearish)
*   **SMC (Price Action)**:
    *   **FVG (Fair Value Gaps)**: Detects 3-candle imbalances (±2 points).
    *   **MSB (Market Structure Break)**: Identifies structural shifts (±3 points).
*   **Macro Bias**: FII Sentiment scraper (Bearish override currently active).

### B. Hybrid Strike Selection
*   **Mode 1: Scalper (Default)**
    *   **Trigger**: Normal signals (Score 4-8).
    *   **Strike**: OTM (ATM ± 50).
    *   **Goal**: Quick 10-15% snipes based on momentum.
*   **Mode 2: Rider (A+ Setup)**
    *   **Trigger**: Score ≥ 9 OR High Volume Ratio (>1.5x).
    *   **Strike**: **Deep ITM (ATM ± 100)**.
    *   **Goal**: Multi-day trend capture with High Delta (~0.80) and low time decay.

---

## 3. Risk Management Framework
*   **Position Sizing**: Risk-Constrained Kelly Criterion (Fractional 0.5 Alpha).
*   **Daily Trade Limit**: 5 trades/day (Aggressive Scalping).
*   **Circuit Breakers**:
    *   Max Daily Loss: 5% of capital.
    *   Max Concurrent Positions: 3.
    *   Max Capital Deployment: Dynamic (90% for <₹20k accounts).
*   **VIX Adaptation**: Relaxed penalties. Bot remains active even in VIX > 25 (Extreme Volatility) with only a minor (+1) threshold bump.

---

## 4. Revision History & Adaptations

### v2.0 — Foundation
*   Initial Kite API integration and Paper Trading monitor.
*   Implementation of basic Technical Indicators.

### v2.1 — Localization & Availability
*   **IST Timezone Fix**: Forced `Asia/Kolkata` labels on the Lightweight Charts.
*   **Time Filter Removal**: Disabled the 09:15-09:45 and 14:30-15:30 blockades to capture opening/closing volatility.

### v2.2 — The Aggressor (Current)
*   **Frequency Boost**: Evaluation loop shortened from 60s to 15s.
*   **Aggressive Thresholds**: Lowered `minSignalScore` from 7 to 4-6 depending on regime.
*   **VIX Relaxation**: Removed "AVOID" filters for VIX 22-25.
*   **Hybrid Logic**: Added **Deep ITM** selection for A+ setups to enable "Big Time Rides."
*   **SMC Sniper Mode**: Integrated **Fair Value Gaps (FVG)** and **Market Structure Breaks (MSB)** into the core scoring engine.
*   **Adaptive Trend Anchor**: Refined the 75m trend filter to allow **Rangebound Scalping** while maintaining strict alignment during **Trending Regimes**.

---

### v2.3 — Institutional Sniper (Current)
*   **Multi-Timeframe (MTF) Alignment**: Integrated 1m, 15m, and 75m candlestick pattern verification (Marubozu, Harami, Doji, Pin Bar).
*   **Nested SMC**: Detects high-probability **Nested FVGs** (1m gaps inside 15m institutional zones).
*   **Macro Veto**: Penalizes (-5 points) trades that oppose the **FII Macro Sentiment** in Rangebound/Unknown regimes.
*   **Rangebound Guard**: Increases signal threshold to **6** and caps position sizing to **1 Lot** during sideways markets to preserve capital and trade limits.
*   **Black Box Logging**: Heartbeat recording now captures full institutional snapshots (MTF patterns, all FVG/OB zones) for post-trade forensic analysis.

---

## 5. Planned Enhancements (Backlog)
- [ ] **Partial Exit Logic**: Book 70% at 15% profit, leave 30% for the "Ride."
- [ ] **Automated Backtest Loop**: Integrate `parameter-optimizer.js` to run daily against heartbeat logs.
- [ ] **Advanced OB Mitigation**: Track when Order Blocks are "tapped" and remove them from visualization.
