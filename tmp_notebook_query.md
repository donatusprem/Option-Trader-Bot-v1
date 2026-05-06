I'm running a walk-forward analysis on an options trading bot for Nifty index (India). The strategy uses a layered SMC (Smart Money Concepts) multi-timeframe approach:

**Current Pipeline:**
- HTF (15m): Bias must be BULL or BEAR (no RANGE)
- MTF (5m): Price must be at an institutional zone (FVG, Order Block, or Liquidity Sweep)
- LTF (1m): Confirmed trigger (engulf, pin, micro-BoS)
- Confluence: VWAP bands, AVWAP anchors, Volume Profile POC, Options PCR

**Entry signals:** SMC structure (Fair Value Gaps, Order Blocks, Liquidity Sweeps)
**Exit:** Fixed 1:2 R:R, intraday cutoff

**WFA Results problem:**
- 68 trades in test window, PF=0.68, ₹-10.7K loss
- Max consecutive loss = 9
- The strategy FINDS setups (regime filter passes ~66%) but they're not profitable

**Questions:**
1. Is SMC structure not predictive for Nifty index options? The concepts work for stocks/forees but options have theta decay that changes the math.
2. Is entry timing wrong? The multi-timeframe confirmation might make us late - we enter after the move already happened.
3. Is 1:2 R:R too aggressive? Options theta decay means we need different RR than directional trades.
4. Should we focus on options-specific edges like volatility crush, gamma scalping, or ITM buying vs OTM speculation?

What approach would you recommend for index options? Should we rethink to mean reversion, breakout-only, or a completely different options-specific strategy?