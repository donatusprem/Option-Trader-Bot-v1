/**
 * Theta Tracker — Phase 6.0 WS3
 *
 * Passive measurement of time-decay drag on open option-buy positions.
 * Annotates each trade with observed-theta metrics; does NOT add a new
 * exit gate (exit-rules.js stays the single source of truth for closure).
 *
 * Definition (observed, not greek):
 *   thetaPerHour   = (entryPrice - currentPremium) / hoursElapsed
 *                  = ₹ premium lost per hour, given current price
 *                  > 0 means the trade is underwater on a per-hour basis
 *   thetaPctPerHour = thetaPerHour / entryPrice * 100
 *
 * For a winning trade (currentPremium > entry), thetaPerHour is negative
 * (i.e. there is no decay drag, gamma is winning the fight).
 *
 * The tracker mutates `trade.theta = { thetaPerHour, thetaPctPerHour, hoursElapsed, ts }`.
 * Lifecycle managers and the dashboard read this to decide on warnings.
 *
 * Pure-function design: no side effects beyond the trade.theta annotation.
 * No I/O. No timers. Caller decides cadence.
 */

/**
 * @param {object} trade   — { entryPrice, timestamp }
 * @param {number} ltp     — current premium
 * @param {number} [nowMs] — override for tests (default Date.now())
 * @returns {{thetaPerHour:number, thetaPctPerHour:number, hoursElapsed:number, ts:number} | null}
 */
function update(trade, ltp, nowMs = Date.now()) {
  if (!trade || !Number.isFinite(ltp) || !Number.isFinite(trade.entryPrice) || trade.entryPrice <= 0) {
    return null;
  }
  const entryTime = new Date(trade.timestamp).getTime();
  if (!Number.isFinite(entryTime)) return null;

  const hoursElapsed = Math.max(1 / 60, (nowMs - entryTime) / 3600000); // floor at 1 minute
  const thetaPerHour = +((trade.entryPrice - ltp) / hoursElapsed).toFixed(4);
  const thetaPctPerHour = +((thetaPerHour / trade.entryPrice) * 100).toFixed(4);

  trade.theta = { thetaPerHour, thetaPctPerHour, hoursElapsed: +hoursElapsed.toFixed(3), ts: nowMs };
  return trade.theta;
}

/**
 * Convenience classifier — returns 'NEUTRAL' | 'WARN' | 'SEVERE' based on thetaPctPerHour.
 * Caller can choose to log/broadcast on transitions; no exit decisions made here.
 */
function severity(theta) {
  if (!theta || !Number.isFinite(theta.thetaPctPerHour)) return 'NEUTRAL';
  const p = theta.thetaPctPerHour;
  if (p >= 30) return 'SEVERE';   // ≥ 30% premium lost per hour → bleeding
  if (p >= 15) return 'WARN';     // 15-30% per hour → notable drag
  return 'NEUTRAL';
}

export const ThetaTracker = { update, severity };
export default ThetaTracker;
