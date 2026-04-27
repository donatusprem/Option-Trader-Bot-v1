# NAD Sniper v4.0 — Intelligence Brief
*NotebookLM Research Synthesis · 2026-04-27*

---

## The Uncomfortable Truths First

Before adding features, Socrates asks: *do we actually know what we think we know?*

| Claim | What We Have | What We Need to Trust It |
|---|---|---|
| 72.7% Win Rate | 19-day backtest | 6+ months, WFO-validated |
| PF = 2.26 | In-sample | Out-of-sample holdout (30% reserved) |
| +39.1% return | Simulated fills | Live slippage modeled (0.1–1.5% per order) |
| 1-trade/day rule works | Higher WR by cherry-picking | Does alpha survive when we scale to 2–3 trades/day? |
| SMC/FVG signals work | Pattern detection | Are we fitting noise or capturing institutional footprint? |

> **Core risk:** Research shows ~44% of strategies that backtest well fail on fresh data. Our 19-day window is too short to know which camp we're in.

---

## Current Architecture Gap Map

The v3.2 bot has a strong structural core (CHoCH → FVG → 1m refinement → BSM pricing). These are the missing layers:

```
SIGNAL CHAIN TODAY:
  [5m CHoCH] → [5m FVG] → [1m entry] → [BSM-priced strike] → EXECUTE

SIGNAL CHAIN v4.0 SHOULD BE:
  [Regime Gate] → [5m CHoCH] → [5m FVG] → [IV/HV check]
      → [1m entry] → [BSM-priced strike]
      → [30s premium trajectory confirm] → EXECUTE
      → [Dynamic sizing] → [Partial exits] → [ATR trailing stop]
```

Every arrow we're missing is a source of unexplained drawdown.

---

## Priority Improvements (Ranked by Impact-to-Effort)

### Priority 1 — Regime Detection Gate `[HIGH IMPACT / MEDIUM EFFORT]`

**The question we're not asking:** *Is today a trending day or a choppy day?*

Running directional SMC entries in a ranging/choppy market is the single largest source of whipsaw losses. A simple regime gate could eliminate 30–40% of bad trades.

**Implementation:**
```javascript
// Regime classifier — runs on 15m data before any signal processing
function classifyRegime(candles15m) {
  const adx = calculateADX(candles15m, 14);
  const vixLevel = getIndiaVIX();        // live via Kite MCP
  const atrRatio = currentATR / avgATR20d;

  if (adx > 25 && atrRatio > 1.1)  return 'TRENDING';
  if (adx < 20 && vixLevel < 14)   return 'RANGING';
  if (vixLevel > 20)                return 'HIGH_VOL';
  return 'NEUTRAL';
}

// Strategy mapping per regime
const REGIME_STRATEGY = {
  TRENDING:  'NAD_SNIPER',          // our current directional bot — enable
  RANGING:   'GAMMA_SCALP',         // delta-neutral, profit from whip — future
  HIGH_VOL:  'SELL_PREMIUM',        // IV expansion = sell straddles/strangles — future
  NEUTRAL:   'NAD_SNIPER_CAUTIOUS', // same logic, 0.5x position size
};
```

**Gate rule:** If regime ≠ TRENDING, either skip the trade or halve position size.

---

### Priority 2 — 30-Second Option Premium Trajectory Confirmation `[HIGH IMPACT / LOW EFFORT]`

**The question we're not asking:** *Is the option premium already repricing against us in the seconds before we execute?*

Backtests assume instant fills at signal price. In live markets, by the time our signal fires, smart money may already be pushing the premium down. This is "catching a falling knife."

**Implementation:**
```javascript
async function premiumTrajectoryCheck(strike, optionType, timeoutMs = 30000) {
  const samples = [];
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const ltp = await getLTP(strike, optionType);  // Kite MCP: get_ltp
    samples.push({ time: Date.now(), price: ltp });
    await sleep(5000);  // sample every 5 seconds, 6 samples in 30s
  }

  const trend = linearSlope(samples);  // positive = premium rising = OK to buy
  return trend > 0;  // only enter if premium is moving WITH us
}
```

**Cost:** 30 seconds of delay. **Benefit:** Eliminates entries into reversing premiums — estimated to filter ~20% of bad entries.

---

### Priority 3 — IV vs. HV Divergence Filter `[HIGH IMPACT / MEDIUM EFFORT]`

**The question we're not asking:** *Are we overpaying for the option we're about to buy?*

The BSM fix in v3.2 correctly prices fair value. But it doesn't gate us from buying when market IV is inflated vs. realized HV. Buying overpriced premium = the house edge works against us.

**Rule:**
```
If IV_percentile > 60th percentile → SKIP directional buying
If IV > 1.3 × HV_30day            → SKIP (paying 30% premium over fair)
If IV < 40th percentile            → GREEN LIGHT (cheap options, momentum plays)
```

**Implementation:** Already have BSM. Add a pre-trade IV/HV check using 30-day rolling realized vol vs. current ATM IV from Kite quotes.

---

### Priority 4 — ATM/ITM Strike Enforcement `[HIGH IMPACT / LOW EFFORT]`

**The question we're not asking:** *Are we ever accidentally buying OTM options?*

OTM options have low Delta (0.10–0.25) and bleed Theta fast. For scalping, we need Gamma acceleration — which means ATM (Delta ~0.50) or slight ITM.

**Hardcode rule:**
```javascript
function selectStrike(spotPrice, direction, optionChain) {
  // Target: Delta between 0.40 and 0.60 (ATM band)
  const ATM_strike = Math.round(spotPrice / 50) * 50;

  // For scalping: ATM or one strike ITM only
  const strike = direction === 'CALL'
    ? ATM_strike           // at the money
    : ATM_strike;          // same — ATM put

  // HARD BLOCK: never go more than 1 strike OTM
  const otmDistance = Math.abs(strike - spotPrice) / 50;
  if (otmDistance > 1) throw new Error(`OTM_BLOCK: strike ${strike} too far from spot ${spotPrice}`);

  return strike;
}
```

---

### Priority 5 — Dynamic Position Sizing `[MEDIUM IMPACT / MEDIUM EFFORT]`

**The question we're not asking:** *Why do we trade the same size in a calm 12 VIX as in a 22 VIX storm?*

Fixed 1-lot sizing is not risk management — it's risk ignorance. The 1–2% rule must be implemented dynamically.

**Formula:**
```
base_lots = floor((capital × 0.015) / (entry_premium × 75))  // 1.5% risk per trade
vol_scalar = base_ATR_20d / current_ATR  // shrink in volatile markets
final_lots = max(1, floor(base_lots × vol_scalar))
```

At ₹12,000 capital with ₹80 entry premium → base_lots ≈ 3 lots → scale down if ATR is elevated.

---

### Priority 6 — Partial Profit Booking `[MEDIUM IMPACT / LOW EFFORT]`

**Current rule:** Full exit at target. **Problem:** We leave profits on the table when momentum carries.

**New rule:**
```javascript
// Phase 1: At 45% premium gain → sell 50% of position
if (currentPremium >= entryPremium * 1.45) {
  exitPartial(0.5);
  setTrailingStop(currentPremium * 0.85);  // 15% ATR trailing on remainder
}

// Phase 2: Trail the rest — let it run or stop out at 15% below peak
```

---

### Priority 7 — Walk-Forward Validation `[CRITICAL / ONE-TIME EFFORT]`

**The question we haven't asked:** *Is our 72.7% WR real alpha or 19-day luck?*

**Procedure:**
1. Take full data history (minimum 6 months of Nifty 1m + 5m OHLCV)
2. Split: 70% train (Jan–Mar), 30% holdout (Apr onwards)
3. Run current v3.2 logic on holdout — does WR stay above 65%?
4. If WR drops >30% on holdout → overfitting confirmed → rerun with looser parameters

**Red flag threshold:** Sharpe ratio dropping >50% on out-of-sample = overfit. Re-tune.

---

### Priority 8 — Circuit Breakers `[CRITICAL / LOW EFFORT]`

**Currently missing:** Nothing stops the bot from trading through a catastrophic day.

```javascript
const CIRCUIT_BREAKERS = {
  maxDailyDrawdown: 0.05,     // halt if day P&L < -5% of capital
  maxConsecutiveLosses: 3,    // pause 2 hours after 3 losses in a row
  maxLatency_ms: 500,         // skip order if Kite API response > 500ms
  maxDailyTrades: 3,          // hard cap — prevent overtrading
};

function checkCircuitBreakers(state) {
  if (state.dayPnL / state.capital < -CIRCUIT_BREAKERS.maxDailyDrawdown) {
    haltTrading('DAILY_DRAWDOWN_EXCEEDED');
  }
  if (state.consecutiveLosses >= CIRCUIT_BREAKERS.maxConsecutiveLosses) {
    pauseTrading(2 * 60 * 60 * 1000, 'CONSECUTIVE_LOSS_PAUSE');
  }
}
```

---

## Time-of-Day Filter (Quick Win)

The notebook is explicit: **don't trade the first 30 minutes**. Open volatility is noise.

```javascript
const TRADING_WINDOW = {
  entry_start: '10:00',   // earliest entry — initial volatility settled
  entry_cutoff: '13:30',  // no new entries after 1:30 PM (premium decay risk)
  force_exit: '15:15',    // hard exit all positions — no overnight risk
};
```

---

## The v4.0 Build Sequence

Don't build everything at once. Socrates: *which stone do you place first in a wall?*

```
Week 1: Regime gate + time filter + circuit breakers  (defensive foundation)
Week 2: ATM enforcement + partial profit booking       (quick alpha improvement)
Week 3: Premium trajectory confirmation               (execution quality)
Week 4: IV/HV filter + dynamic sizing                 (Greek intelligence)
Week 5: Walk-forward validation on full dataset        (trust verification)
Future: RL exit agent, multi-strategy per regime       (institutional layer)
```

---

## The Three Questions v4.0 Must Answer Before Each Trade

1. **Is today's regime right for this strategy?** (Regime Gate)
2. **Is the premium fairly priced right now?** (IV/HV check + premium trajectory)
3. **Have we sized correctly for today's volatility?** (Dynamic sizing)

If any answer is "no" → skip. The best trade is sometimes no trade.

---

## Realistic Performance Targets

| Metric | v3.2 (19d backtest) | v4.0 Target | Why |
|---|---|---|---|
| Win Rate | 72.7% | 74–78% | Regime gate removes low-quality trades |
| Profit Factor | 2.26 | 2.5–3.0 | Partial exits + better strikes |
| Max Drawdown | unknown | < 8% | Circuit breakers + regime filter |
| Trades/day | 1 | 1–2 | Quality over quantity |
| Monthly return | unknown | 8–15% | Compounding with dynamic sizing |

> Targeting 90%+ WR is a trap — it forces hidden risks (giant stops, averaging down) that wipe accounts. 75% WR with PF > 2.5 is institutional-grade and sustainable.

---

*Sources: NotebookLM · Algorithmic Option Trading - Nifty notebook · Session 5b5c85ec · 2026-04-27*
