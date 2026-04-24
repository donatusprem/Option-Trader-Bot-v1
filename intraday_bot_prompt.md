# Intraday NIFTY/BankNIFTY Trading Bot — Framework Integration

> **For:** Antigravity / Codex  
> **Base:** Existing Zerodha Kite MCP system  
> **Decision Model:** `Structure → Phase → Level → Bias → Setup → Confirmation → Entry → SL → Management`

---

## MODULE 1: PRE-MARKET ENGINE
> Runs 9:00–9:15 AM IST

Fetch and compute daily:

- **PDH / PDL** from previous session close
- **Opening Range** = first 15min high/low after 9:15
- **Key intraday zones** = prior day swing highs/lows + round numbers (50pt intervals)
- **FII/DII net flow** from NSE data (bullish if FII net positive >500Cr)
- **India VIX** level (high >18 = reduce size; extreme >22 = no trade)
- **PCR** (>1.2 bullish; <0.8 bearish)
- **Max Pain** for weekly expiry

**Output:**
```json
{
  "pdh": 0,
  "pdl": 0,
  "or_high": 0,
  "or_low": 0,
  "vix": 0,
  "pcr": 0,
  "max_pain": 0,
  "fii_flow": 0,
  "zones": []
}
```

---

## MODULE 2: STRUCTURE DETECTOR

**Timeframes:** 15min chart (primary) + 5min chart (execution)

```
HH + HL sequence (min 3 pivots) → UPTREND
LH + LL sequence (min 3 pivots) → DOWNTREND
Equal highs/lows within 0.1%   → RANGE
```

**Classification:** `TREND_UP | TREND_DOWN | RANGE | UNDEFINED`

**Market Phase Detection:**

| Condition | Phase |
|-----------|-------|
| Price compressing, ATR shrinking | `ACCUMULATION` |
| Range break with volume spike | `EXPANSION` |
| Extended move + RSI divergence | `DISTRIBUTION` |

---

## MODULE 3: BIAS ENGINE

```python
if price > PDH and structure == TREND_UP:
    bias = BULLISH
elif price < PDL and structure == TREND_DOWN:
    bias = BEARISH
elif or_low < price < or_high:
    bias = NEUTRAL      # no directional trade
else:
    bias = UNDEFINED    # wait

# Conflicting bias → NO_TRADE
```

---

## MODULE 4: SETUP DETECTOR

### A. BREAKOUT
- Level tested 2+ times
- Tight consolidation at level (last 3 candles range < 0.3% of price)
- Strong breakout candle closes beyond level with body >60% of candle
- **Entry:** retest candle close OR 5min candle close above breakout level

### B. PULLBACK (Institutional)
- Trend confirmed (Module 2)
- Price pulls back to structure support/resistance zone
- Retracement 38–61% Fibonacci of last swing
- **Entry:** first 5min candle close that reclaims trend direction

### C. RANGE MEAN REVERSION
- Structure = `RANGE` only
- Entry near range extremes only (top 10% or bottom 10% of range)
- Fade into mean
- **DO NOT trade range midpoint**

---

## MODULE 5: LIQUIDITY TRAP FILTER

```python
if price swept PDH/PDL by <0.2% and returned:
    flag = LIQUIDITY_GRAB

if LIQUIDITY_GRAB + reversal_candle:
    signal = HIGH_PROB_REVERSAL

if false_breakout (breaks level, no follow-through in 2 candles):
    flag = TRAP → skip trade
```

**SMC Sweep Logic:**
- SSL sweep below max pain → look for **calls**
- BSL sweep above max pain → look for **puts**

---

## MODULE 6: ENTRY DECISION MODEL

### Gate Check — need ALL 3:

| # | Condition |
|---|-----------|
| 1 | **Level** — price at mapped PDH/PDL/OR/zone |
| 2 | **Structure** — structure supports direction |
| 3 | **Confirmation** — candle close confirms (no anticipation) |

### Confluence Scoring (need ≥ 3/5):

- [ ] Structure direction aligned
- [ ] Bias direction aligned
- [ ] Phase = EXPANSION (not distribution)
- [ ] PCR aligned
- [ ] FII flow aligned

---

## MODULE 7: STOP LOSS (INVALIDATION LOGIC)

> SL = where trade thesis dies, NOT arbitrary points

| Setup | SL Placement |
|-------|-------------|
| Breakout Long | Beyond consolidation low |
| Breakout Short | Beyond consolidation high |
| Pullback | Beyond structure swing defining trend |
| Range Trade | Beyond range extreme + 0.1% buffer |

**Rule:** SL placed beyond liquidity zone (beyond the wick, not at it)

---

## MODULE 8: POSITION SIZING

```python
capital        = account_balance          # from Kite MCP
risk_per_trade = capital * 0.01           # 1% hard cap
sl_points      = abs(entry - stop_loss)
qty            = floor(risk_per_trade / (sl_points * lot_value))
qty            = min(qty, max_lots_allowed)  # cap at 2 lots intraday
```

---

## MODULE 9: TRADE MANAGEMENT

**After entry:**
- No exit in first 15min unless SL hit
- Trail SL to last confirmed structure swing after each new HH (long) or LL (short)
- **Exit signal:** 5min candle close against trend direction
- **Hard exits:** distribution phase detected OR VIX spike >3% from entry

**Avoid:**
- Emotional / P&L-based panic exits
- Holding losers past SL
- Adding to losing positions

---

## MODULE 10: SESSION RULES

```
Max 1 trade per session
No options buy on expiry day
New positions → next week expiry only
Wait for confirmed SSL/BSL sweep before entry
All SL decisions on 5min candle close (not wick)
```

---

## OUTPUT FORMAT

```json
{
  "date": "YYYY-MM-DD",
  "pre_market": {
    "pdh": 0,
    "pdl": 0,
    "vix": 0,
    "pcr": 0,
    "bias_score": 0
  },
  "structure": "TREND_DOWN",
  "phase": "EXPANSION",
  "bias": "BEARISH",
  "setup_detected": "BREAKOUT",
  "confluences": ["structure", "pcr", "fii_flow"],
  "confluence_score": 3,
  "entry_price": 24200,
  "sl": 24310,
  "target": 23980,
  "rr": 2.1,
  "position_size": 1,
  "trade_decision": "EXECUTE | WAIT | NO_TRADE",
  "reason": "..."
}
```

---

## INTEGRATION NOTES

| Component | Detail |
|-----------|--------|
| Broker | Zerodha Kite MCP |
| Order type | NRML, regular variety, DAY validity |
| Execution TF | 5min OHLCV |
| Structure TF | 15min |
| Levels TF | Daily |
| Alerts | Telegram/webhook on setup detection |
| Journal | Auto-write on trade close |

---

## BUILD ORDER FOR ANTIGRAVITY

Build modular — each module testable standalone.

```
Phase 1 → Module 1 + 2 + 3   (pre-market + structure + bias)
Phase 2 → Module 4 + 5        (setups + liquidity filter)
Phase 3 → Module 6 + 7 + 8   (entry + SL + sizing)
Phase 4 → Module 9 + 10       (management + session rules)
Phase 5 → Output + Kite integration + journaling
```

> Validate each phase with 5 days of backtested data before proceeding to next.
