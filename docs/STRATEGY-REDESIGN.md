# Strategy Redesign — Evidence-First Signal Discovery

> Created 2026-05-23. Motivation: the SMC/AVWAP/macro/composite stack is high-complexity,
> hard to validate, and doesn't produce enough WFA-validated trades. Rather than invent
> another clever entry, this redesign starts from a measured question: **which simple
> setups actually predict price?** Build only on signals with demonstrated edge.

## The reliability principle

No entry signal is "assured profitable" — markets are adversarial. What we *can* do is
deploy only setups whose **positive expectancy survives out-of-sample**, and be honest
when a setup has no edge. Reliability = a disciplined filter, not a magic trigger.

The pipeline:

1. **Signal-quality probe** (`scripts/signal-edge-probe.js`) — for each candidate setup,
   measure the forward spot return aligned to the signal's direction, per regime, per
   horizon. This isolates *signal* from *execution*: if a trigger can't beat ~0 on raw
   forward return, no exit will save it.
2. **Regime-conditional**: keep a setup only in the regimes where it's +EV.
3. **Walk-forward**: in-sample edge is free; only OOS counts. Then add option pricing +
   costs (the probe is on spot, which is the *upper bound* of available edge).

## Findings (11y, 2015–2026 Nifty 5-min; spot forward return %)

| Setup | Best regime | 30-min edge | 60-min edge | Win% | n | Verdict |
|---|---|---|---|---|---|---|
| RSI mean-reversion fade | — | −0.017 | −0.022 | 48 | 5k | **Negative — drop** |
| Bollinger fade | — | −0.012 | −0.015 | 49 | 19k | **Negative — drop** |
| Opening-range breakout | RANGE | ~0 | neg | 50 | 2.9k | No edge |
| Supertrend flip | trend dir | +0.008 | +0.010 | 48 | 5.6k | Weak positive |
| Prev-day-high breakout | TREND_UP | +0.011 | +0.014 | 55 | 0.4k | **Edge (small n)** |
| VWAP-loss continuation | TREND_DOWN | +0.015 | +0.026 | 55 | 1.6k | **Best edge** |

Two structural truths fall out:

- **Mean-reversion fades lose.** Buying dips / fading extremes on Nifty 5-min has negative
  expectancy across all regimes and horizons, on huge samples. This is robust. It explains
  why the Path B range-fade bled (−₹15k raw). **Retire it.**
- **The edge is trend *continuation*, asymmetric to the short side.** Price losing VWAP in
  a downtrend is the single most reliable signal. Indices fall faster than they rise →
  downside continuation pays more than upside.
- Even the best edge is *small* (+0.026%/60min). Profit therefore depends on **R:R and cost
  control**, not the trigger. A 53–55% directional hit rate only makes money if winners are
  meaningfully larger than losers and option spread/theta is contained.

## Regime → strategy map (target architecture)

The router (already scaffolded in `backtest-v5.js` for Path B) dispatches by regime to the
setups validated +EV for that regime:

| Regime | Strategy | Direction bias | Rationale |
|---|---|---|---|
| TREND_DOWN | **VWAP-loss continuation** (primary) | short (BUY_PUT) | Strongest measured edge |
| TREND_UP | Prev-day-high breakout + VWAP-reclaim | long (BUY_CALL) | Modest measured edge |
| BREAKOUT | Supertrend-flip momentum | trend dir | Weak but positive |
| RANGE | **flat** (no fade) | — | Fades are −EV; sitting out beats losing |
| VOLATILE | flat | — | Avoid; size→0 |

This is the opposite of the current design in one key way: **RANGE is now flat, not a fade.**
We monetize the trend regimes and refuse to trade the regime where we have no edge.

## Execution layer (where the actual money is made)

Because the signal edge is thin, the execution layer carries profitability:

- **Asymmetric R:R**: let trend-continuation winners run (the 60-min edge is bigger than
  30-min → don't choke winners early). The breakeven shield currently yanks winners at +5%
  — that must be relaxed for these trades.
- **Cost control**: ATM/slightly-ITM strikes (delta ≥ ~0.5) so the small spot move converts
  to premium; avoid far-OTM lottery strikes that the current path sometimes picks.
- **Loss control**: tight, regime-aware stops; small size on lower-conviction setups.
- **Costs in the backtest**: add spread + slippage to the option fills before trusting any
  PnL — the spot edge is an upper bound.

## Build order (proposed)

1. **Retire Path B range-fade** as a profit strategy (keep the router; RANGE → flat). Data-backed.
2. **Build the trend-continuation strategy** (`trend-continuation.js`): VWAP-loss-short in
   TREND_DOWN + prev-day-high-long in TREND_UP, ATR stops, asymmetric target. Unit-tested,
   wired into `backtest-v5.js` behind a flag, then WFA-swept.
3. **Relax the breakeven shield** for these trades so winners run (B3 lever already identified).
4. **Add cost modelling** to the engine fills, re-run WFA, and only then judge profitability.

## Honest caveats

- Probe edges are on *spot*, pre-cost. Real option PnL will be lower; some "edges" may not
  survive costs. Treat the probe as a *filter that removes bad ideas*, not proof of profit.
- Multiple setups × regimes × horizons were tested → some apparent positives are luck. The
  ones with both large n and cross-horizon consistency (VWAP-down) are the trustworthy ones.
- The regime tag in the probe is a cheap EMA20/50 proxy, not the production HMM. Directionally
  fine; the production strategy uses the real detector (now P50-loosened, see CHANGELOG Path A).
