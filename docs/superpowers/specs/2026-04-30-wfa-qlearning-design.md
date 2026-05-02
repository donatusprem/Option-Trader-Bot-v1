# WFA + Q-Learning Pre-trainer — Design Spec
*Date: 2026-04-30*

---

## 1. Problem

The NAD Sniper runs both a `DIRECTIONAL_SNIPER` and `VERTICAL_SPREAD` strategy with static indicator parameters. There is no validation that those parameters generalise across unseen market regimes (overfitting risk). The Q-learning exit agent (`QLearningAgent`) exists and is wired into the lifecycle manager but starts every bot restart with a blank Q-table (zero training), making it purely exploratory and unreliable for weeks.

---

## 2. Goals

1. **Phase 1 — WFA**: Validate that the best IS parameters hold up on OOS data across 48 rolling windows (Jan 2022 → Apr 2026). Write validated params to `data/optimized-params.json` only if WFOE ≥ 0.6.
2. **Phase 2 — Q-train**: Pre-train the Q-exit agent on historical trade trajectories derived from validated WFA params, so the bot starts with an informed Q-table.
3. **Capital gate**: WFA runs both strategies separately. Vertical Spread results are informational only until account capital exceeds the required margin threshold. Directional Sniper params are the live update target now.

---

## 3. Data Pipeline

```
data_bank/historical/nifty_minute.json     (1m, 2015-01-09 → 2026-04-08, ~1.04M candles)
         │
         ▼
scripts/build-5m-bank.js  [extend existing]
         │
         ▼
data_bank/historical/nifty_5minute_full.json   (5m aggregated, full 11yr range, ~55k candles)
         │
    ┌────┴────────────────┐
    ▼                     ▼
scripts/run-wfa.js     scripts/pretrain-q.js
    │                     │
    ▼                     ▼
data/optimized-params.json      data_bank/q_table.json
data/wfa-report.json
```

**Source integrity:** `nifty_minute.json` is never modified. The 5m full bank is a derived artifact and can be regenerated.

---

## 4. Phase 1 — WFA Engine (`scripts/run-wfa.js`)

### 4.1 Window Structure

- **Range**: Jan 2022 → Apr 2026 (4.3 years, avoids pre-COVID noise)
- **IS window**: 6 months
- **OOS window**: 1 month
- **Step**: 1 month (rolling)
- **Windows**: ~42 IS/OOS pairs

### 4.2 Optimization Metric

**Primary score** (IS window only):
```
monthlyEdge = expectancy_inr × trades_per_month
```

**Hard guardrails** (both must pass, else candidate score = 0):
- Profit Factor ≥ 1.3
- Max Consecutive Losses ≤ 4

**WFOE gate** (OOS evaluation):
```
WFOE = (OOS_profit / IS_profit) × (IS_months / OOS_months)
```
Target: median WFOE across all windows ≥ 0.6. Below this, nothing is written.

### 4.3 Parameter Grid

Reuses `PARAM_GRID` from `src/analytics/parameter-optimizer.js` but augmented with our new structural engines:
- **SMC (New)**: fvgMinSize `[5, 10, 15]`, swingLength `[1, 3, 5]`
- **VWAP (New)**: sdMultipliers used for exit logic scaling (e.g., `[1, 2, 3]`)
- **Legacy Indicators (Phasing out)**: 
  - RSI: period `[10, 14]`, overbought `[70, 75]`, oversold `[25, 30]`
  - Supertrend: multiplier `[2, 3]`
  - EMA: fast `[9, 13]`, medium `[21, 26]`

*Note: Since the strategy is migrating heavily to SMC+VWAP, we constrain the legacy indicator grid to reduce combinatorial explosion.*

Total combinations: Target roughly ~2,000 candidates per window to keep computation time manageable.

### 4.4 Dual-TF Trade Simulation (per trade)

With the latest structural upgrades, the simulation logic operates natively via the `DirectionalStrategy` and `SetupDetector`:
1. **Engine Instantiation**: WFA instantiates the strategy engine with the candidate parameters.
2. **Native VWAP/SMC Evaluation**: The engine dynamically evaluates the 1m continuous candles, running `VWAPEngine` and `SMCEngine` natively without needing an external shim.
3. **Execution Logic**: Entry requires a verified SMC 1m trigger + VWAP alignment (as integrated natively).
4. **Slippage & Exits**: Apply standard 1.5% slippage. Exit rules are evaluated on 1m bars using the existing structural SL and premium capping rules.

### 4.5 Output

**Written only if median WFOE ≥ 0.6:**
```json
// data/optimized-params.json
{
  "version": 7,
  "strategy": "DIRECTIONAL",
  "performance": {
    "wfoe": 0.74,
    "medianMonthlyEdge": 4200,
    "sharpe": 1.2,
    "windowCount": 42
  },
  "params": { "rsi": {}, "ema": {}, "supertrend": {}, "bollinger": {} },
  "stableParams": ["ema.fast", "supertrend.multiplier"],
  "generatedAt": "2026-04-30"
}
```

**Always written (for review):**
```json
// data/wfa-report.json
{
  "windows": [
    {
      "is": { "start": "2022-01", "end": "2022-06", "score": 4800, "pf": 1.6, "trades": 18 },
      "oos": { "start": "2022-07", "end": "2022-07", "score": 3200, "pf": 1.4, "wfoe": 0.72 },
      "bestParams": {}
    }
  ],
  "summary": { "medianWfoe": 0.71, "stableParams": [], "verdict": "PASS" }
}
```

Both strategies run separately. Vertical Spread report is written but its params are not auto-applied while capital is below margin threshold.

### 4.6 Performance Optimization

Processing ~42 windows × ~2,000 candidates requires running roughly ~84,000 independent backtest loops.
To ensure this runs efficiently:
- **Worker Threads**: The WFA engine will utilize Node.js `worker_threads` (e.g., pooling via `p-limit` or a native worker pool) to distribute candidate grids across available CPU cores.
- **Shared Memory**: Read-only historical candle data arrays should be passed to workers via `SharedArrayBuffer` or instantiated once per worker to minimize serialization overhead.

---

## 5. Phase 2 — Q-Learning Pre-trainer (`scripts/pretrain-q.js`)

### 5.1 Dependency

Runs after Phase 1. Reads `data/optimized-params.json`. Exits with clear error if file missing or WFOE < 0.6.

### 5.2 Replay Harness

1. Run full backtest on entire 4.3yr range using validated params → collect all simulated trades
2. For each trade, load its 1m candles (entry → exit bar range)
3. Replay bar-by-bar:
   - Build state snapshot: `{ pnlPct, ageMinutes, currentVix, distToSL, distToTgt, breakevenActive, peakGain, vwapDistPct, smcOpposingStructDist }`
     *(Note: we append VWAP distance and SMC opposing structure distance so the Q-agent is structurally aware).*
   - Call `qAgent.act(trade, snap)` → HOLD / EXIT / TIGHTEN
   - Simulate outcome (did price hit SL or target on next bar?)
   - Accumulate trajectory
4. Call `qAgent.learn(finalPnlPct, exitReason)` at trade close
5. Repeat — epsilon decays naturally across all trades

### 5.3 Output Guard

Writes `data_bank/q_table.json` only if ≥ 50 trades were replayed. Below that the table is noise.

```
Pre-training complete: 312 trades replayed | Q-table: 1,847 entries | Final ε: 0.18
```

### 5.4 Warm Start Effect

The live `QLearningAgent` loads the pre-trained Q-table at startup. Epsilon arrives at its decayed value (~0.18 after 300 trades) instead of starting at 0.30. The agent exploits learned patterns from day one, refining further from each live paper trade.

---

## 6. New npm Scripts

```json
"build-5m-bank":  "node scripts/build-5m-bank.js",
"wfa":            "node scripts/run-wfa.js",
"pretrain-q":     "node scripts/pretrain-q.js"
```

Run order:
```bash
npm run build-5m-bank   # one-time, extends existing script
npm run wfa             # ~10-20 min depending on grid size
npm run pretrain-q      # ~2-5 min
# restart bot
```

---

## 7. TDD Test Plan

Tests live in `tests/`. Node built-in test runner (`node --test`).

### Phase 1 Tests (`tests/wfa.test.js`)
- `build5mCandles()` aggregates 1m → correct OHLCV
- `build5mCandles()` handles gaps (missing 1m bars within a 5m window)
- `scoreWindow()` returns 0 when PF < 1.3
- `scoreWindow()` returns 0 when maxConsecLosses > 4
- `scoreWindow()` returns monthlyEdge when both guardrails pass
- `calcWfoe()` matches formula: `(OOS/IS) × (IS_months/OOS_months)`
- `findFvgTap()` returns tap price when 1m bar crosses 50% of gap body
- `findFvgTap()` returns null (falls back to bar close) when no tap found
- Full WFA run on synthetic 2yr candle fixture → `wfa-report.json` has correct structure

### Phase 2 Tests (`tests/pretrain-q.test.js`)
- Pre-trainer exits cleanly when `optimized-params.json` missing
- Pre-trainer exits cleanly when WFOE < 0.6 in params file
- Trade replay produces a non-empty Q-table for a single synthetic trade
- `learn()` is called exactly once per replayed trade
- Q-table not written when < 50 trades replayed
- Q-table written and loadable by `QLearningAgent` when ≥ 50 trades

---

## 8. Files Created / Modified

| File | Action |
|---|---|
| `scripts/build-5m-bank.js` | Extend — write `nifty_5minute_full.json` |
| `scripts/run-wfa.js` | New |
| `scripts/pretrain-q.js` | New |
| `tests/wfa.test.js` | New |
| `tests/pretrain-q.test.js` | New |
| `package.json` | Add 3 npm scripts |
| `data/optimized-params.json` | Written by WFA (if WFOE ≥ 0.6) |
| `data/wfa-report.json` | Written by WFA always |
| `data_bank/q_table.json` | Written by pre-trainer (if ≥ 50 trades) |

**Not touched:** `src/analytics/q-learning-agent.js`, `src/execution/lifecycle-manager.js`, `src/analytics/parameter-optimizer.js`, live bot code.
