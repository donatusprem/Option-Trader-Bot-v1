/**
 * Synthetic GIFT — Phase 7.0 WS1
 *
 * Live GIFT Nifty bias is derived from overnight basis vs Nifty cash open.
 * For backtest replay we don't have GIFT historicals (the contract only
 * goes back to 2023 and Kite history isn't archived in `data_bank/`), so we
 * SYNTHESIZE the same overnight signal from observable Nifty cash gap:
 *
 *   gap     = dayOpen - prevDayClose
 *   gapPct  = gap / prevDayClose * 100
 *
 * Bias bands mirror the live `gift-nifty._computeBias()` thresholds, scaled
 * to %ages (so they're invariant across spot levels):
 *
 *   gapPct >  0.30 (~75pt @ 25k) → STRONG_BULL
 *   gapPct >  0.10 (~25pt)       → BULL
 *   gapPct < -0.30               → STRONG_BEAR
 *   gapPct < -0.10               → BEAR
 *   else                         → NEUTRAL
 *
 * Score follows the live `BIAS_MAP` so downstream composite weights apply
 * unchanged: STRONG_BULL=+1, BULL=+0.5, NEUTRAL=0, BEAR=-0.5, STRONG_BEAR=-1.
 *
 * Pure function — no I/O, no state.
 */

const BIAS_MAP = { STRONG_BULL: 1, BULL: 0.5, NEUTRAL: 0, BEAR: -0.5, STRONG_BEAR: -1 };

/**
 * @param {number|null} prevDayClose  — last close of previous trading day
 * @param {number|null} dayOpen       — first open of current trading day
 * @returns {{bias:string, score:number, gap:number, gapPct:number} | null}
 */
export function syntheticGiftFromGap(prevDayClose, dayOpen) {
  if (!Number.isFinite(prevDayClose) || prevDayClose <= 0) return null;
  if (!Number.isFinite(dayOpen) || dayOpen <= 0) return null;

  const gap = +(dayOpen - prevDayClose).toFixed(2);
  const gapPct = +((gap / prevDayClose) * 100).toFixed(4);

  let bias;
  if (gapPct > 0.30 && gap > 0) bias = 'STRONG_BULL';
  else if (gapPct > 0.10) bias = 'BULL';
  else if (gapPct < -0.30 && gap < 0) bias = 'STRONG_BEAR';
  else if (gapPct < -0.10) bias = 'BEAR';
  else bias = 'NEUTRAL';

  return { bias, score: BIAS_MAP[bias], gap, gapPct };
}

export { BIAS_MAP as SYNTHETIC_GIFT_BIAS_MAP };
export default syntheticGiftFromGap;
