/**
 * Single source of truth for option-buy exit rules.
 *
 * Both the live engine (TradeLifecycleManager) and the backtest engine call
 * `evaluateExit()` with a price snapshot. If the rules diverged the backtest
 * would optimise a strategy the live bot never runs — so they don't.
 *
 * Snapshot shape:
 *   {
 *     worst:       number,    // worst PREMIUM seen in this window (current ltp live, intrabar BSM backtest)
 *     best:        number,    // best PREMIUM seen in this window
 *     spotWorst:   number?,   // worst SPOT for the trade direction (bar low for CE, high for PE)
 *     spotBest:    number?,   // best SPOT  for the trade direction
 *     ageMinutes:  number,    // minutes since entry
 *     currentTime: Date,      // IST clock for cutoff checks
 *     currentVix:  number?,   // only if vix-spike-exit should run
 *   }
 *
 * Rules in strict priority order:
 *   1. structural-stop-loss   — spot crossed trade.stopLossIndex (fill: snapshot.worst — current premium)
 *                               Falls back to premium ≤ trade.stopLoss only if spotWorst not provided.
 *                               Spec: "SL is where the thesis dies" — that's the SPOT level. The premium
 *                               number is just the fill we get when we exit there.
 *   2. premium-target         — best premium ≥ entry × 1.8 (80% gain).
 *                               Decoupled from spot/index: an OTM option must actually appreciate in
 *                               premium, not just have spot reach a level that leaves strike OTM.
 *                               trade.targetIndex kept for diagnostics only — does not trigger exit.
 *   3. trailing-stop          — after profit ≥ activationPct,    (fill: trail price)
 *                               worst ≤ HWM × (1 − trailPct/100)
 *   4. vix-spike-exit         — currentVix > entryVix × 1.03     (fill: snapshot.worst)
 *   5. intraday-cutoff        — currentTime ≥ 15:20 IST          (fill: snapshot.worst)
 *
 * Returns { reason, exitPrice } or null. Pure function — no side effects, no I/O.
 */

const INTRADAY_CUTOFF_MIN = 15 * 60 + 20; // 15:20 IST

/**
 * @param {object} trade   — { entryPrice, stopLoss, target, highWaterMark, trailingActivationPct, trailingStop, vixAtEntry }
 * @param {object} snap    — price snapshot (see header)
 * @returns {{ reason: string, exitPrice: number } | null}
 */
export function evaluateExit(trade, snap) {
  const { worst, best, spotWorst, currentTime, currentVix } = snap;
  const isBull = trade.optionType === 'CE';

  // 0. Hard premium cap — structural SL is the thesis exit; this is capital protection.
  //    Prevents ITM option premium collapsing -40%+ before spot reaches structural level.
  //    Exit at cap price (realistic market-order fill), not the bar's worst.
  if (trade.entryPrice) {
    const maxLossPct = trade.maxPremiumLossPct ?? 20;
    const capPrice = +(trade.entryPrice * (1 - maxLossPct / 100)).toFixed(2);
    if (worst <= capPrice) {
      return { reason: 'hard-premium-stop', exitPrice: capPrice };
    }
  }

  // 1. Structural stop loss — SPOT-level when available, premium-level fallback
  if (trade.stopLossIndex != null && Number.isFinite(spotWorst)) {
    const broken = isBull
      ? spotWorst <= trade.stopLossIndex
      : spotWorst >= trade.stopLossIndex;
    if (broken) {
      // Fill at current premium — theta + adverse move are the realised cost
      return { reason: 'structural-stop-loss', exitPrice: worst };
    }
  } else if (trade.stopLoss != null && worst <= trade.stopLoss) {
    return { reason: 'structural-stop-loss', exitPrice: trade.stopLoss };
  }

  // 2. Premium-based target — use trade.target set by the strategy (1.5× entry default).
  //    trade.targetIndex is kept for diagnostics but does NOT trigger exit.
  if (trade.entryPrice) {
    const premiumTarget = trade.target || +(trade.entryPrice * 1.5).toFixed(2);
    if (best >= premiumTarget) {
      return { reason: 'premium-target', exitPrice: +premiumTarget.toFixed(2) };
    }
  }

  // 3. Trailing stop — only after activation profit threshold from HWM
  if (trade.highWaterMark && trade.entryPrice) {
    const peakProfitPct = ((trade.highWaterMark - trade.entryPrice) / trade.entryPrice) * 100;
    const activationPct = trade.trailingActivationPct ?? 20;
    if (peakProfitPct >= activationPct) {
      const trailPct = trade.trailingStop ?? 10;
      const trailPrice = +(trade.highWaterMark * (1 - trailPct / 100)).toFixed(2);
      if (worst <= trailPrice) {
        return { reason: 'trailing-stop', exitPrice: trailPrice };
      }
    }
  }

  // 4. VIX spike exit — only if entry VIX recorded
  // v4.3: Raised from 1.03 to 1.10 — 3% was too tight, normal intraday VIX
  // fluctuation is 5-10%. Only exit on genuine vol spikes (≥10% increase).
  if (trade.vixAtEntry && currentVix && currentVix > trade.vixAtEntry * 1.10) {
    return { reason: 'vix-spike-exit', exitPrice: worst };
  }

  // 5. Intraday cutoff — must close before 15:30 close
  if (currentTime) {
    const mins = currentTime.getHours() * 60 + currentTime.getMinutes();
    if (mins >= INTRADAY_CUTOFF_MIN) {
      return { reason: 'intraday-cutoff', exitPrice: worst };
    }
  }

  return null;
}

/**
 * Mutates the trade in place to apply the breakeven shield: once profit ≥ 5%,
 * raise the stop loss to entry + 0.5 so a winning trade can't flip into a loser.
 *
 * Returns the new SL if it was changed, or null.
 */
export function applyBreakevenShield(trade, ltp) {
  if (trade.breakevenShieldActive || !trade.entryPrice || !ltp) return null;
  const profitPct = ((ltp - trade.entryPrice) / trade.entryPrice) * 100;
  if (profitPct < 5) return null;
  const newSL = +(trade.entryPrice + 0.5).toFixed(2);
  if (trade.stopLoss != null && newSL <= trade.stopLoss) return null;
  trade.originalSL = trade.stopLoss;
  trade.stopLoss = newSL;
  // Use the hard premium cap (rule 0) to enforce breakeven instead of moving
  // stopLossIndex to entry spot. Entry-spot SL is too tight — normal Nifty intraday
  // ATR (~20-30pt/min) triggers it immediately, causing most trades to stop at -0.5%.
  // Setting maxPremiumLossPct=0 means rule 0 fires when premium drops below entry price,
  // which is the correct "don't let a winner become a loser" invariant.
  trade.maxPremiumLossPct = 0;
  trade.breakevenShieldActive = true;
  return newSL;
}

export default { evaluateExit, applyBreakevenShield };
