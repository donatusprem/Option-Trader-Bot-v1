# NAD Sniper: System Audit & Hardening Roadmap
*Date: 2026-04-29 · Author: Antigravity AI*

---

## 1. System Audit Overview

This audit evaluates the current NAD Sniper v4.2 implementation against "Institutional Grade" standards derived from recent Smart Money Concepts (SMC) and Walk-Forward Analysis (WFA) research.

### 🔴 Critical Adjustments (High Priority)
- **Momentum-Filtered SMC**: Current FVG/OB detection is too sensitive to noise.
    - *Adjustment*: Implement a **1.5x ATR Body Filter** for the "gap" candle.
- **Execution Confirmation**: Entries are currently immediate upon candle close.
    - *Adjustment*: Implement a **30-Second Premium Trajectory Check** to ensure the option price is accelerating *before* entry.
- **Friction Modeling**: Backtest slippage (0.5%–1.0%) is likely underestimating real-world Nifty costs.
    - *Adjustment*: Shift to **1.5% mandatory slippage** for all backtests.

### 🟡 Operational & Risk Improvements (Medium Priority)
- **Position Sizing**: Currently fixed at 1% capital risk.
    - *Adjustment*: Integrate **Regime-Aware Sizing** using the `kellyMultiplier` from the `RegimeDetector`.
- **Partial Profit Booking**:
    - *Adjustment*: Implement a 50% exit at +45% gain.
    - **IMPORTANT CONSTRAINT**: Partial booking is only possible for positions with an **even number of lots** (> 1 lot). For 1-lot accounts, the bot must remain in "Full-Exit" mode or use a trailing stop.

---

## 2. Implementation Roadmap

### Phase 1: Signal Hardening
1. [ ] Update `StructureDetector.js` with the 1.5x ATR Displacement check.
2. [ ] Add `premiumTrajectoryCheck` logic to `index.js`.
3. [ ] Flip `isLimitReached` from hardcoded `false` to adaptive logic.

### Phase 2: Performance Validation
1. [ ] Update `backtest.js` with 1.5% slippage.
2. [ ] Run a **Walk-Forward Analysis (WFA)** pass using a 6:1 rolling window.
3. [ ] Audit "Parameter Stability" across windows to detect overfitting.

### Phase 3: Advanced Execution
1. [ ] Implement multi-lot detection logic for **Partial Profit Booking**.
2. [ ] Integrate Q-Learning for dynamic parameter optimization (Researching).

### Phase 4: Data Stabilization & Performance [ACTIVE]
1. [x] **Harvest WFA Data**: Gathered 1-minute historical data for Nifty Futures (May26), Spot, and VIX for April-May 2026.
2. [ ] **Optimize Pipeline**: Implement incremental resampling and indicator caching to resolve $O(N^2)$ bottlenecks.
3. [ ] **Execute WFA**: Run the 1152-parameter grid search across the April-May training period.
4. [ ] **Institutional Journaling**: Document results in `@v5_institutional_research`.
