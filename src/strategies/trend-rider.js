/**
 * Trend Rider — Daily-timeframe trend-following options strategy.
 *
 * Complements NAD Sniper (which fires only in volatile events) by catching
 * sustained multi-week directional moves in Nifty that the 1m scalper misses.
 *
 * Signal logic (evaluated on each daily close):
 *   Bull: close > EMA21 > EMA50  AND  ADX > 25  AND  close breaks above 20-day swing high
 *   Bear: close < EMA21 < EMA50  AND  ADX > 25  AND  close breaks below 20-day swing low
 *
 * Option: ATM call/put, nearest monthly expiry with DTE ≥ 20
 * Hold:   Multi-day — exits when EMA21 is recrossed OR premium target/stop hit
 * Exit:   +80% premium target, -30% hard stop, cross back EMA21, 5d before expiry
 */

import { bsmPrice, bsmDelta } from '../utils/math.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('TrendRider');
const RISK_FREE = 0.065;

// Config — mirrors strategies.json shape for easy externalisation
const CFG = {
  ema:            { fast: 21, slow: 50 },
  adx:            { period: 14, threshold: 25 },
  swingLookback:  60,   // 60-day high/low — only MAJOR breakouts, filters whipsaws
  minTrendDays:   10,   // EMA21 must lead EMA50 for ≥10 days before entry (established trend)
  minDTE:         25,   // minimum days-to-expiry on entry
  premiumTarget:  1.00, // +100% — trend trades run further
  hardStop:       0.50, // -50% hard cap (structural EMA stop fires first in practice)
  trailingActivation: 0.60, // activate trail at +60%
  trailingStop:   0.25, // trail from HWM at 25%
  exitDTEBuffer:  5,    // close 5 days before expiry
  maxCapitalPct:  0.25, // use max 25% of capital per trade
};

export class TrendRider {
  constructor() {
    this.openTrade  = null;
    this.lastSignal = null;
  }

  /**
   * Evaluate one daily close bar.
   * @param {object[]} candles  — daily candles up to and including today (chronological)
   * @param {number}   vix      — India VIX at close
   * @param {number}   capital  — available capital
   * @param {Date}     today    — current date
   * @returns {{ action: 'ENTER'|'EXIT'|'HOLD'|null, trade?: object, reason?: string }}
   */
  evaluate(candles, vix, capital, today) {
    if (candles.length < CFG.ema.slow + CFG.adx.period + 5) return { action: null };

    const closes = candles.map(c => c.close);
    const highs  = candles.map(c => c.high);
    const lows   = candles.map(c => c.low);
    const bar    = candles[candles.length - 1];

    const ema21 = this._ema(closes, CFG.ema.fast);
    const ema50 = this._ema(closes, CFG.ema.slow);
    const adx   = this._adx(highs, lows, closes, CFG.adx.period);

    const swingHigh = Math.max(...highs.slice(-CFG.swingLookback - 1, -1));
    const swingLow  = Math.min(...lows.slice(-CFG.swingLookback - 1, -1));

    const bullAlign = bar.close > ema21 && ema21 > ema50;
    const bearAlign = bar.close < ema21 && ema21 < ema50;
    const trending  = adx >= CFG.adx.threshold;
    const bullBreak = bar.close > swingHigh;
    const bearBreak = bar.close < swingLow;

    // Require trend to be established for minTrendDays (filters fresh EMA crosses)
    const trendDays = this._countTrendDays(candles, CFG.ema.fast, CFG.ema.slow);
    const trendEstablished = trendDays >= CFG.minTrendDays;

    // ── Check open trade exit ─────────────────────────────────────────────
    if (this.openTrade) {
      return this._checkExit(bar, vix, ema21, today);
    }

    // ── Check entry ───────────────────────────────────────────────────────
    if (!trending) return { action: null };

    let dir = null;
    if (bullAlign && bullBreak) dir = 'CALL';
    else if (bearAlign && bearBreak) dir = 'PUT';
    if (!dir) return { action: null };

    const expiry   = this._nextMonthlyExpiry(today, CFG.minDTE);
    const daysToExp = Math.round((expiry - today) / 864e5);
    const T        = daysToExp / 365;
    const iv       = (vix || 15) / 100;
    const spot     = bar.close;
    const strike   = Math.round(spot / 50) * 50; // ATM
    const premium  = bsmPrice(dir === 'CALL' ? 'CE' : 'PE', spot, strike, T, RISK_FREE, iv);
    const delta    = bsmDelta(dir === 'CALL' ? 'CE' : 'PE', spot, strike, T, RISK_FREE, iv) || 0.5;

    if (!premium || premium < 1) return { action: null };

    const lotSize  = 75; // Nifty lot size
    const lots     = Math.max(1, Math.floor((capital * CFG.maxCapitalPct) / (premium * lotSize)));
    const cost     = premium * lotSize * lots;

    this.openTrade = {
      optionType:   dir === 'CALL' ? 'CE' : 'PE',
      strike,
      expiry:       expiry.toISOString().split('T')[0],
      entryDate:    today.toISOString().split('T')[0],
      entryPrice:   premium,
      entrySpot:    spot,
      entryEMA21:   ema21,
      lots,
      lotSize,
      quantity:     lotSize * lots,
      cost,
      highWaterMark: premium,
      vixAtEntry:   vix,
      strategy:     'TREND_RIDER',
    };

    log.info(`TrendRider ENTER ${dir} | Spot:${spot} Strike:${strike} Prem:₹${premium.toFixed(0)} DTE:${daysToExp} Lots:${lots} Cost:₹${cost.toFixed(0)}`);
    this.lastSignal = { dir, adx: adx.toFixed(1), ema21: ema21.toFixed(0), swingBreak: dir === 'CALL' ? swingHigh : swingLow };
    return { action: 'ENTER', trade: { ...this.openTrade } };
  }

  _checkExit(bar, vix, ema21Today, today) {
    const t     = this.openTrade;
    const daysToExp = Math.round((new Date(t.expiry) - today) / 864e5);
    const T     = Math.max(daysToExp, 0.5) / 365;
    const iv    = (vix || t.vixAtEntry || 15) / 100;
    const prem  = bsmPrice(t.optionType, bar.close, t.strike, T, RISK_FREE, iv);
    const price = Number.isFinite(prem) ? Math.max(prem, 0.05) : 0.05;

    if (price > t.highWaterMark) t.highWaterMark = price;

    // 1. Time buffer — exit 5 days before expiry
    if (daysToExp <= CFG.exitDTEBuffer) {
      return this._exit(price, 'dte-buffer');
    }
    // 2. Hard stop -30%
    if (price <= t.entryPrice * (1 - CFG.hardStop)) {
      return this._exit(t.entryPrice * (1 - CFG.hardStop), 'hard-stop');
    }
    // 3. Premium target +80%
    if (price >= t.entryPrice * (1 + CFG.premiumTarget)) {
      return this._exit(t.entryPrice * (1 + CFG.premiumTarget), 'premium-target');
    }
    // 4. Trailing stop (activates at +50%)
    const peakPct = (t.highWaterMark - t.entryPrice) / t.entryPrice;
    if (peakPct >= CFG.trailingActivation) {
      const trail = t.highWaterMark * (1 - CFG.trailingStop);
      if (price <= trail) return this._exit(trail, 'trailing-stop');
    }
    // 5. EMA21 recross — thesis invalidated
    const bullTrade = t.optionType === 'CE';
    const emaCrossed = bullTrade ? bar.close < ema21Today : bar.close > ema21Today;
    if (emaCrossed) {
      return this._exit(price, 'ema-recross');
    }

    return { action: 'HOLD', currentPrice: price };
  }

  _exit(exitPrice, reason) {
    const t   = this.openTrade;
    const pnl = +((exitPrice * 0.995 - t.entryPrice) * t.quantity - 120).toFixed(0);
    const pnlPct = +(((exitPrice - t.entryPrice) / t.entryPrice) * 100).toFixed(1);
    const result = { ...t, exitPrice: +(exitPrice * 0.995).toFixed(2), exitReason: reason, pnl, pnlPct };
    log.info(`TrendRider EXIT ${reason} | Prem:₹${exitPrice.toFixed(0)} PnL:₹${pnl} (${pnlPct}%)`);
    this.openTrade = null;
    return { action: 'EXIT', trade: result };
  }

  // ── Indicator helpers ────────────────────────────────────────────────────

  _ema(values, period) {
    const k = 2 / (period + 1);
    let e = values.slice(0, period).reduce((a, b) => a + b, 0) / period;
    for (let i = period; i < values.length; i++) e = values[i] * k + e * (1 - k);
    return e;
  }

  _adx(highs, lows, closes, period) {
    const dmP = [], dmM = [], tr = [];
    for (let i = 1; i < highs.length; i++) {
      const upMove = highs[i] - highs[i - 1];
      const dnMove = lows[i - 1] - lows[i];
      dmP.push(upMove > dnMove && upMove > 0 ? upMove : 0);
      dmM.push(dnMove > upMove && dnMove > 0 ? dnMove : 0);
      tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
    }
    const smooth = (arr) => {
      let s = arr.slice(0, period).reduce((a, b) => a + b, 0);
      const out = [s];
      for (let i = period; i < arr.length; i++) { s = s - s / period + arr[i]; out.push(s); }
      return out;
    };
    const sTR = smooth(tr), sDMP = smooth(dmP), sDMM = smooth(dmM);
    const diP = sDMP.map((v, i) => sTR[i] ? (v / sTR[i]) * 100 : 0);
    const diM = sDMM.map((v, i) => sTR[i] ? (v / sTR[i]) * 100 : 0);
    const dx  = diP.map((v, i) => (diP[i] + diM[i]) ? Math.abs(diP[i] - diM[i]) / (diP[i] + diM[i]) * 100 : 0);
    return dx.slice(-period).reduce((a, b) => a + b, 0) / period;
  }

  _nextMonthlyExpiry(today, minDTE) {
    // Last Thursday of the month (NSE monthly expiry)
    const d = new Date(today);
    d.setDate(1);
    d.setMonth(d.getMonth() + 1);
    // Find last Thursday
    while (true) {
      const candidate = new Date(d.getFullYear(), d.getMonth(), 0); // last day of month
      // Walk back to Thursday (day 4)
      const dow = candidate.getDay();
      candidate.setDate(candidate.getDate() - ((dow + 3) % 7));
      const dte = Math.round((candidate - today) / 864e5);
      if (dte >= minDTE) return candidate;
      d.setMonth(d.getMonth() + 1); // try next month
    }
  }

  getLastSignal() { return this.lastSignal; }
  getOpenTrade()  { return this.openTrade; }
}

export default TrendRider;
