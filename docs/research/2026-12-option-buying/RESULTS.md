# Does buying Nifty options on these rules make money? (26 Dec 2026)

**No. None of the 14 rules passed, including the bot's current VWAP cross. Keep the bot on paper.**

Rules, costs and the pass mark were written down first in [PREREG.md](PREREG.md). Options are priced from Nifty and India VIX, because no old option prices were available. Scripts are in [pine/](pine).
A profit factor (PF) under 1.00 means the rule lost money. The pass mark is 1.20 with t of at least 1.65.

## The bot's current strategy
| Bars | Period | Trades | Win rate | PF | Average per lot | t |
|---|---|---|---|---|---|---|
| 5 min | Jun to Dec 2026 | 111 | 57% | 0.76 | -₹183 | -1.18 |
| 15 min | May 2025 to Dec 2026 | 122 | 65% | 0.74 | -₹234 | -1.22 |

It wins more often than it loses, but the losses are much bigger than the wins. The quick profit lock (+10%) cuts winners short while a loser can run to a 25-50% premium loss.
The periods are short, so this says "no sign of an edge", not "proven loser".

## New buying-only ideas
| # | Rule | Choose: trades, PF | Judge: trades, PF | Judge t | Judge PF at IV 0.95x / 1.10x VIX |
|---|---|---|---|---|---|
| 1 | Opening range breakout (ORB), 1 hour | 573, 0.93 | 547, 0.95 | -0.45 | 0.99 / 0.87 |
| 2 | ORB with the 20-day trend | 350, 1.05 | 332, 1.11 | 0.70 | 1.17 / 1.02 |
| 3 | ORB after a quiet day | 182, 1.12 | 198, 0.92 | -0.42 | 0.96 / 0.84 |
| 4 | ORB on expiry day | 119, 0.87 | 104, 0.99 | -0.05 | 1.07 / 0.85 |
| 5 | Previous-day high/low break | 547, 0.72 | 522, 0.91 | -0.73 | 0.95 / 0.83 |
| 6 | Gap and go | 141, 0.95 | 86, 0.98 | -0.06 | 1.02 / 0.91 |
| 7 | Last-hour momentum | 738, 0.86 | 733, 0.80 | -2.16 | 0.83 / 0.74 |
| 8 | Last-hour momentum, big days | 361, 1.01 | 331, 0.95 | -0.32 | 0.99 / 0.88 |
| 9 | 20-day breakout, swing | 71, 0.48 | 76, 0.72 | -0.94 | 0.80 / 0.58 |
| 10 | RSI(2) pullback, swing | 85, 1.01 | 110, 0.89 | -0.50 | 0.94 / 0.80 |
| 11 | RSI(2) pullback, calls only | 59, 0.86 | 84, 1.10 | 0.36 | 1.16 / 0.99 |
| 12 | Supertrend flip, swing | 63, 0.64 | 72, 0.88 | -0.38 | 1.00 / 0.68 |

Rule 2 is the only one above 1.00 in both periods at normal VIX pricing (its choose period drops to 0.95 when IV is 10% higher). It is still well short of the pass mark, and with 14 tries the best one looks good partly by luck. It is a candidate for a second look on real option prices, not for trading.

## Why buying is hard here
India VIX averaged 15.6 in 2021-26 while Nifty actually moved at 14.0, so option buyers usually pay for more movement than they get. A buying rule has to beat that gap and the costs.

## Limits
- Prices are modelled. Real spreads, volatility skew and jumps on expiry day are not captured, and exchange holidays are ignored in the days-to-expiry count.
- The model was checked against only one contract pair over four days.
- When a stop and a target fall in the same bar, the stop is assumed first. That is slightly harsh on the bot's strategy.
- The first run used the wrong decay clock and made most rules look good. It was discarded; see the amendment in PREREG.md. The repo's own `backtest-v5.js` still uses that calendar clock, so its intraday results are too optimistic.

## What would change the answer
Real 1-minute option prices. Zerodha's Kite CLI can download them for contracts that have not expired, so saving them every week builds a proper test set from now on. Then retest rule 2 and the current strategy, unchanged.
