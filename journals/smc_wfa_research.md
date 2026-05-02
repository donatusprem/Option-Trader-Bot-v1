# NAD Sniper: System Intelligence & Optimization Journal
*Date: 2026-04-29 · Author: Antigravity AI*

---

## 1. Current System State (The "Status Quo")

To save tokens and provide a clear baseline for future improvements, this section outlines the current implementation of the NAD Sniper v4.2.

### Core Architecture
- **Language/Runtime**: Node.js (v20+), ESM.
- **Deployment**: Dockerized (Multi-container: Bot + Tailscale VPN).
- **Network**: Private mesh via Tailscale; Dashboard served on port 3005.
- **Orchestrator**: `src/index.js` manages the lifecycle of data, analytics, and execution.

### Trading Strategy (NAD Sniper)
- **Primary Model**: Directional option buying (Scalping).
- **Analysis Layers**:
    1. **Regime Gate**: `RegimeDetector` classifies market into TRENDING, RANGEBOUND, BREAKOUT, or HIGH_VOLATILE.
    2. **Structural Footprint**: `StructureDetector` identifies Market Structure Shifts (MSS), CHoCH, and Fair Value Gaps (FVG).
    3. **Institutional Bias**: `BiasEngine` integrates FII/DII net flows to weight trade conviction.
    4. **Momentum Confirmation**: Uses 1m/5m EMA alignment and Supertrend.
- **Execution**:
    - **Strike Selection**: Focused on ATM/ITM (Delta 0.50–0.60) to maximize Gamma acceleration.
    - **Risk Control**: 1.5% capital risk per trade; adaptive daily trade limits (1 in chop, 3 in trend).

### Exit Management (`exit-rules.js`)
- **Structural SL**: Thesis-based exit at Spot level.
- **Premium Cap**: Hard 20% loss limit on option premium.
- **Breakeven Shield**: Moves SL to entry + 0.5 points once 5% profit is reached.
- **Trailing Stop**: Activates at 20% profit, trails by 10% from peak.

---

## 2. Research Findings: Enhanced SMC Identification

*Source: Quantitative Analysis & Web Synthesis*

To improve the accuracy of FVG and Order Blocks (OB) in Nifty's 1m/5m noise, the following rules should be implemented:

### High-Conviction FVG Identification
1. **Momentum Filter**: An FVG is only "tradable" if the middle candle (the gap candle) has a body size > 1.5x the Average True Range (ATR) of the last 20 bars. This filters out "micro-gaps" caused by low-liquidity ticks.
2. **Displacement Check**: The move creating the FVG must also result in a **Break of Structure (BOS)** or **CHoCH**. An FVG in the middle of a range is noise; an FVG that leaves a range is a signal.
3. **Volume Confirmation**: The "gap" candle should have at least 20% higher volume than the preceding 3 candles.

### Reliable Order Block (OB) Logic
1. **The Origin Rule**: The OB is the *last opposite candle* before the impulse move. To be valid, that impulse move must close above/below the previous 15-minute swing high/low.
2. **Refinement**: On Nifty 1m, the "Mean Threshold" (50% level of the OB candle body) is a more reliable entry point than the edge, as it often sees deep retracements before the real move.
3. **Mitigation Tracking**: A POI (Point of Interest) is only active until price touches it once. Secondary touches have significantly lower win rates.

---

## 3. Research Findings: Walk-Forward Analysis (WFA)

*Source: NotebookLM Research Synthesis*

To avoid the "Overfitting Trap" (where a bot performs in backtests but fails in live markets), we must shift from static backtesting to a rolling WFA.

### The Methodology
1. **The 6:1 Ratio**: Use 6 months of training (In-Sample) to optimize parameters, followed by 1 month of testing (Out-of-Sample).
2. **Parameter Stability Test**: If the "optimal" EMA length or RSI threshold jumps wildly between windows (e.g., 20 in Jan, 150 in Feb), the strategy is fitting noise. Look for "Parameter Plateaus" where a range of values yields similar results.
3. **Sharpe Ratio Decay**: Expect a 20-30% drop from In-Sample to Out-of-Sample. If the drop is >50%, discard the model.
4. **WFO Efficiency (WFOE)**: $WFOE = (OOS\_Profit / IS\_Profit) \times (IS\_Time / OOS\_Time)$. Target WFOE > 0.6.

---

## 4. Implementation Roadmap (Next Steps)

1. **[ ] Implement "Premium Trajectory Check"**: Wait 30s after signal to ensure premium is rising.
2. **[ ] Update FVG Logic**: Add the "1.5x ATR Body" momentum filter.
3. **[ ] Create WFA Script**: Build a utility in `src/analytics/backtest.js` to automate the 6:1 rolling validation.
4. **[ ] Enable Partial Exits**: Modify `lifecycle-manager.js` to allow selling 50% of the position at +45% gain.
