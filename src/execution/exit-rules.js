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
 * Phase 6.0 WS1 — Recalculate SL/target/HWM after the actual fill arrives.
 *
 * The signal computes premium SL/target from the LTP at decision time, but the
 * MARKET order fills at a different price (slippage). Without recalc, a 2%
 * slippage on a 1.5x target (50% gain) silently becomes a 47% gain target,
 * and a 40% SL becomes 38.8% — both off-spec.
 *
 * This preserves the percentage relationships the strategy intended:
 *   - new stopLoss     = actualFill * (originalStopLoss     / originalEntry)
 *   - new target       = actualFill * (originalTarget       / originalEntry)
 *   - highWaterMark    = max(actualFill, currentHWM) so we don't trip trailing instantly
 *
 * Index-level stopLossIndex / targetIndex are NOT recalculated — those are
 * SPOT levels and don't move with premium fills.
 *
 * Idempotent: re-running with the same fill returns false, no mutation.
 *
 * @param {object} trade          — must contain entryPrice (signal price), stopLoss, target
 * @param {number} actualFill     — average_price from order history
 * @returns {boolean}             — true if levels were adjusted, false otherwise
 */
export function recalcLevelsFromFill(trade, actualFill) {
  if (!trade || !Number.isFinite(actualFill) || actualFill <= 0) return false;
  const orig = trade.signalEntryPrice ?? trade.entryPrice;
  if (!Number.isFinite(orig) || orig <= 0) return false;
  if (Math.abs(actualFill - orig) / orig < 0.0001) return false; // < 0.01% drift, no-op
  if (trade._levelsRecalcedFor === actualFill) return false; // already done

  // Capture original signal-time levels once for diagnostics + idempotency
  if (trade.signalEntryPrice == null) trade.signalEntryPrice = orig;
  if (trade.signalStopLoss == null && trade.stopLoss != null) trade.signalStopLoss = trade.stopLoss;
  if (trade.signalTarget == null && trade.target != null) trade.signalTarget = trade.target;

  if (trade.stopLoss != null) {
    trade.stopLoss = +(actualFill * (trade.signalStopLoss / orig)).toFixed(2);
  }
  if (trade.target != null) {
    trade.target = +(actualFill * (trade.signalTarget / orig)).toFixed(2);
  }
  trade.entryPrice = actualFill;
  trade.highWaterMark = Math.max(actualFill, trade.highWaterMark || 0);
  trade._levelsRecalcedFor = actualFill;
  return true;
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
  // Step 4 — activation is configurable per-trade. Default 5 (preserves Phase 6
  // test contract); strategy trades carry ~12 so a winner gets room to breathe
  // before the stop is yanked to breakeven and rule-0 stops it at ~entry.
  const activation = trade.breakevenActivationPct ?? 5;
  if (profitPct < activation) return null;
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

/**
 * Phase 6.0 WS4 — Profit-Lock Shield (10% lock, 5% trail).
 *
 * Second-stage shield that fires AFTER the breakeven shield. Once peak gain
 * reaches `lockAtPct` (default 10%), guarantee at least `trailPct` floor
 * (default 5% above entry) and tighten the trailing-stop band so a runaway
 * winner gives back no more than `trailPct` from the peak.
 *
 * Mechanics:
 *   - Floor: hard premium stop at entry × (1 + trailPct/100). evaluateExit
 *     rule 0 enforces via maxPremiumLossPct = -trailPct (negative-loss = profit floor).
 *   - Trail tighten: trailingActivationPct → lockAtPct, trailingStop → trailPct.
 *     This makes the trailing-stop rule (rule 3) fire from a smaller giveback.
 *
 * Idempotent. Coexists with applyBreakevenShield: shield fires at +5% and
 * locks SL to entry+0.5; profit-lock fires at +10% and locks floor at entry × 1.05.
 * Both can be active at once — the tighter floor wins.
 *
 * @param {object} trade  — { entryPrice, highWaterMark, profitLockShieldActive }
 * @param {number} ltp    — current premium
 * @param {object} [opts] — { lockAtPct = 10, trailPct = 5 }
 * @returns {{ activated:boolean, floor:number, trailFromHWM:number } | null}
 */
export function applyProfitLockShield(trade, ltp, opts = {}) {
  if (!trade || trade.profitLockShieldActive) return null;
  if (!trade.entryPrice || !Number.isFinite(ltp)) return null;

  const lockAtPct = opts.lockAtPct ?? 10;
  const trailPct = opts.trailPct ?? 5;

  const peak = Math.max(trade.highWaterMark || 0, ltp);
  const peakProfitPct = ((peak - trade.entryPrice) / trade.entryPrice) * 100;
  if (peakProfitPct < lockAtPct) return null;

  // Lock floor at entry × (1 + trailPct/100). Since rule 0 uses
  //   capPrice = entryPrice × (1 - maxPremiumLossPct/100),
  // a negative pct yields capPrice ABOVE entry — the profit floor.
  trade.maxPremiumLossPct = -trailPct;

  // Tighten trailing-stop activation/trail so giveback is bounded by trailPct.
  trade.trailingActivationPct = Math.min(trade.trailingActivationPct ?? 20, lockAtPct);
  trade.trailingStop = Math.min(trade.trailingStop ?? 10, trailPct);
  trade.profitLockShieldActive = true;

  const floor = +(trade.entryPrice * (1 + trailPct / 100)).toFixed(2);
  return { activated: true, floor, trailFromHWM: trailPct };
}

export function applyPartialExit(trade, ltp, opts = {}) {
  if (!trade || !trade.entryPrice || !Number.isFinite(ltp)) return null;
  if (trade._partialExitFired) return null;

  const thresholdPct = opts.profitThresholdPct ?? 15;
  const fraction = opts.partialFraction ?? 0.5;
  const tightenTrailPct = opts.tightenTrailToPct ?? 5;

  const peak = Math.max(trade.highWaterMark || 0, ltp);
  const peakProfitPct = ((peak - trade.entryPrice) / trade.entryPrice) * 100;
  if (peakProfitPct < thresholdPct) return null;

  const lots = trade.lots ?? 1;
  if (lots < 2) return null;

  const partialQty = Math.ceil(lots * fraction);
  if (partialQty < 1) return null;

  trade._partialExitFired = true;
  trade._partialExitLots = partialQty;
  trade._partialExitThresholdPct = thresholdPct;
  trade._partialExitPartialFraction = fraction;
  trade._partialExitLtp = ltp;

  trade.trailingActivationPct = Math.min(
    trade.trailingActivationPct ?? 20,
    tightenTrailPct + (trade.profitLockShieldActive ? 0 : thresholdPct * 0.5)
  );
  trade.trailingStop = Math.min(trade.trailingStop ?? 10, tightenTrailPct);

  return {
    activated: true,
    partialLots: partialQty,
    remainingLots: lots - partialQty,
    partialPremium: +(ltp * partialQty * (trade.lotSize || 1)).toFixed(2),
    trailActivationPct: trade.trailingActivationPct,
    trailStopPct: trade.trailingStop,
  };
}

/**
 * Partition a trade into two sub-trades for partial exit.
 * Returns { primary: tradeWithReducedQty, secondary: closedTrade }.
 * Call this when the partial exit condition fires — it splits the position
 * into a reduced primary that keeps trailing and a secondary that books profit.
 *
 * @param {object} trade
 * @param {number} partialLots — number of lots to close in partial exit
 * @param {number} exitPrice — premium at which partial exit fires
 * @param {string} reason
 * @returns {{ primary: object, secondary: object }}
 */
export function partitionTrade(trade, partialLots, exitPrice, reason) {
  const remainingLots = (trade.lots ?? 1) - partialLots;
  const lotSize = trade.lotSize || 1;
  const partialQty = partialLots * lotSize;
  const remainingQty = remainingLots * lotSize;

  const primary = { ...trade };
  primary.lots = remainingLots;
  primary.quantity = remainingQty;
  primary.totalCost = +(exitPrice * remainingQty).toFixed(2);
  primary._partialExitCompleted = true;

  const secondary = {
    ...trade,
    id: trade.id ? `${trade.id}-PE` : undefined,
    lots: partialLots,
    quantity: partialQty,
    totalCost: +(exitPrice * partialQty).toFixed(2),
    status: 'CLOSED',
    exit: {
      exitPrice,
      pnl: +((exitPrice - trade.entryPrice) * partialQty).toFixed(2),
      pnlPct: +((((exitPrice - trade.entryPrice) / trade.entryPrice) * 100)).toFixed(2),
      reason,
      ts: Date.now(),
      partial: true,
    },
  };

  return { primary, secondary };
}

export default { evaluateExit, applyBreakevenShield, applyProfitLockShield, applyPartialExit, partitionTrade, recalcLevelsFromFill };
