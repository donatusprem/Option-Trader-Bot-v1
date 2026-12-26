# Option-buying tests: rules written before any result was seen (26 Dec 2026)

**Data.** NSE:NIFTY and NSE:INDIAVIX on TradingView. This plan gives 5-minute bars from Jun 2026, 15-minute from May 2025, 1-hour from Jan 2021, and daily from before 2009. No historical option prices, so options are priced with Black-Scholes, IV = India VIX.

**Costs.** Zerodha rate card per lot of 65 (`src/utils/charges.js`) plus 0.25% of premium each way for the spread.

**Contracts.** Intraday: at-the-money, nearest weekly expiry (Thursday until Aug 2025, Tuesday after). Swing: at-the-money, 30 days to expiry at entry. Always one long option, never a sold leg.

**Entries and exits.** Entry at the close of the signal bar. If a stop and anything better fall in one bar, the stop is assumed first. Intraday trades close by 15:15. One trade per day, except the bot's own rule.

## Candidates (fixed settings, no tuning)
Current bot
- B5 / B15: VWAP cross as in `config/strategies.json`, with the bot's stop, 40% target, 20% cap, breakeven, profit lock and trailing exits, on 5- and 15-minute bars. VWAP uses equal weights because Kite sends no volume for the index.

Intraday, 1-hour bars. Choose period 2021-23, judge period 2024 to Dec 2026
1. ORB: first hourly close outside the 09:15-10:15 range. Stop at the middle of that range.
2. ORB with trend: 1, only on the side of the 20-day average.
3. ORB after a quiet day: 1, only when the previous day's range was under 0.8 x its 10-day average.
4. ORB on expiry day only.
5. Previous-day high/low break, stop at the previous close.
6. Gap and go: gap over 0.4% and first hour closes further the same way. Stop at the first hour's far end.
7. Last-hour momentum: at 14:15 buy in the direction of the day's move so far, out at 15:15 (after Baltussen et al., intraday momentum).
8. Same, only when the move is over 0.5%.

Swing, daily bars. Choose 2009-17, judge 2018 to Dec 2026
9. 20-day breakout, out on the opposite 10-day extreme.
10. RSI(2) pullback: call when RSI(2) < 10 above the 200-day average, put for the mirror, out on a close back across the 5-day average.
11. Calls only version of 10.
12. Supertrend(10,3) direction, entered on the flip, out on the opposite flip.
Swing options are rolled (sold and re-bought, costs paid) when 7 days are left.

## Pass rule
In the judge period: profit factor >= 1.20 after costs, t >= 1.65, at least 60 trades. Also profitable in the choose period. And still PF >= 1.10 in the judge period with IV 10% higher than VIX.
14 rules are tried, so one lucky pass is quite possible. A pass earns a paper-trading trial, not real money.

## Amendment, after the first intraday run (same day)
The first run priced time in calendar years. Every rule looked good, some with t above 2.5, which was a warning sign. On a calendar clock an option loses only about a fifth of a day's value between 10:15 and 15:15, while nearly all of the market's movement happens then, so buying intraday is priced far too cheaply.
Checked against real NSE prices (NIFTY 29 Dec 2026 25250 call and put, 24 hourly bars, 21-24 Dec): implied volatility drifted from 12.2% down to 9.0% on the calendar clock, but stayed at 11.8-12.9% on a trading-day clock with 40% of the variance overnight (measured from Nifty itself, 2021-26). That is about 0.95 x VIX.
So all results use the trading-day clock. They are shown with IV at 0.95, 1.00 and 1.10 x VIX; the pass rule is applied at 1.00 as registered. No strategy rule was changed. The first run's numbers are discarded.

B5/B15 were written up above with a 20% premium cap. The live code actually uses a cap that moves with VIX (25-50%) and a stop at the nearest swing low or high, so the test follows the live code. Entries run 09:45-14:30, at most five a day, one position at a time.
