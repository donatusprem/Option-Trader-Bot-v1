/**
 * Technical Indicators — computes RSI, MACD, Bollinger, EMA, ATR, Supertrend, VWAP.
 * Works on OHLCV candle arrays.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('Indicators');

export class TechnicalIndicators {
  /**
   * Calculate all indicators on a candles array.
   * @param {Array} candles - [{date, open, high, low, close, volume}, ...]
   * @param {object} params - indicator parameters from strategies.json
   * @returns {object} computed indicators for the latest candle
   */
  static computeAll(candles, params) {
    if (!candles || candles.length < 50) {
      log.warn(`Insufficient candles: ${candles?.length || 0}, need 50+`);
      return null;
    }

    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const volumes = candles.map(c => c.volume);

    const result = {
      rsi: this.RSI(closes, params.rsi.period),
      macd: this.MACD(closes, params.macd.fast, params.macd.slow, params.macd.signal),
      bollinger: this.BollingerBands(closes, params.bollinger.period, params.bollinger.stdDev),
      ema: {
        fast: this.EMA(closes, params.ema.fast),
        medium: this.EMA(closes, params.ema.medium),
        slow: this.EMA(closes, params.ema.slow)
      },
      atr: this.ATR(highs, lows, closes, params.atr.period),
      supertrend: this.Supertrend(highs, lows, closes, params.supertrend.period, params.supertrend.multiplier),
      vwap: this.VWAP(candles),
      candlePattern: this.CandlePattern(candles),
      volumeAvg: this.SMA(volumes, 20),
      currentVolume: volumes[volumes.length - 1],
      currentClose: closes[closes.length - 1],
      previousClose: closes[closes.length - 2],
      timestamp: candles[candles.length - 1].date
    };

    result.volumeRatio = result.volumeAvg > 0
      ? result.currentVolume / result.volumeAvg
      : 0;

    return result;
  }

  // ─── RSI ────────────────────────────────────────────────────────────────────

  static RSI(closes, period = 14) {
    if (closes.length < period + 1) return null;

    let gainSum = 0, lossSum = 0;
    for (let i = 1; i <= period; i++) {
      const change = closes[i] - closes[i - 1];
      if (change > 0) gainSum += change;
      else lossSum += Math.abs(change);
    }

    let avgGain = gainSum / period;
    let avgLoss = lossSum / period;

    for (let i = period + 1; i < closes.length; i++) {
      const change = closes[i] - closes[i - 1];
      avgGain = (avgGain * (period - 1) + (change > 0 ? change : 0)) / period;
      avgLoss = (avgLoss * (period - 1) + (change < 0 ? Math.abs(change) : 0)) / period;
    }

    if (avgLoss === 0) return 100;
    const rs = avgGain / avgLoss;
    return 100 - (100 / (1 + rs));
  }

  // ─── MACD ───────────────────────────────────────────────────────────────────

  static MACD(closes, fast = 12, slow = 26, signal = 9) {
    if (closes.length < slow + signal) return null;

    const emaFast = this._emaArray(closes, fast);
    const emaSlow = this._emaArray(closes, slow);

    const macdLine = [];
    const startIdx = slow - 1;
    for (let i = startIdx; i < closes.length; i++) {
      macdLine.push(emaFast[i] - emaSlow[i]);
    }

    const signalLine = this._emaArray(macdLine, signal);
    const len = macdLine.length;

    return {
      macd: macdLine[len - 1],
      signal: signalLine[signalLine.length - 1],
      histogram: macdLine[len - 1] - signalLine[signalLine.length - 1],
      prevHistogram: len > 1 ? macdLine[len - 2] - signalLine[signalLine.length - 2] : 0,
      crossover:  len > 1 &&
                  macdLine[len - 2] < signalLine[signalLine.length - 2] &&
                  macdLine[len - 1] > signalLine[signalLine.length - 1],
      crossunder: len > 1 &&
                  macdLine[len - 2] > signalLine[signalLine.length - 2] &&
                  macdLine[len - 1] < signalLine[signalLine.length - 1]
    };
  }

  // ─── Bollinger Bands ────────────────────────────────────────────────────────

  static BollingerBands(closes, period = 20, stdDev = 2) {
    if (closes.length < period) return null;

    const sma = this.SMA(closes, period);
    const slice = closes.slice(-period);
    const mean = slice.reduce((s, v) => s + v, 0) / period;
    const variance = slice.reduce((s, v) => s + (v - mean) ** 2, 0) / period;
    const sd = Math.sqrt(variance);

    const upper = sma + stdDev * sd;
    const lower = sma - stdDev * sd;
    const width = (upper - lower) / sma * 100;
    const currentClose = closes[closes.length - 1];
    const pctB = (currentClose - lower) / (upper - lower);

    return { upper, middle: sma, lower, width, pctB, bandwidth: sd };
  }

  // ─── EMA ────────────────────────────────────────────────────────────────────

  static EMA(closes, period) {
    const arr = this._emaArray(closes, period);
    return arr[arr.length - 1];
  }

  static _emaArray(data, period) {
    const k = 2 / (period + 1);
    const ema = [data[0]];
    for (let i = 1; i < data.length; i++) {
      ema.push(data[i] * k + ema[i - 1] * (1 - k));
    }
    return ema;
  }

  // ─── SMA ────────────────────────────────────────────────────────────────────

  static SMA(data, period) {
    if (data.length < period) return null;
    const slice = data.slice(-period);
    return slice.reduce((s, v) => s + v, 0) / period;
  }

  // ─── ATR ────────────────────────────────────────────────────────────────────

  static ATR(highs, lows, closes, period = 14) {
    if (highs.length < period + 1) return null;

    const trs = [];
    for (let i = 1; i < highs.length; i++) {
      const tr = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
      trs.push(tr);
    }

    let atr = trs.slice(0, period).reduce((s, v) => s + v, 0) / period;
    for (let i = period; i < trs.length; i++) {
      atr = (atr * (period - 1) + trs[i]) / period;
    }
    return atr;
  }

  // ─── Supertrend ─────────────────────────────────────────────────────────────

  /**
   * Proper stateful Supertrend — bands ratchet in the trend direction and
   * the trend only flips when price closes through the active band.
   */
  static Supertrend(highs, lows, closes, period = 10, multiplier = 3) {
    const n = closes.length;
    if (n < period + 2) return null;

    // Step 1: True Range per candle (index i = 1..n-1)
    const tr = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      tr[i] = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
    }

    // Step 2: Wilder's smoothed ATR
    const atr = new Array(n).fill(0);
    let initSum = 0;
    for (let i = 1; i <= period; i++) initSum += tr[i];
    atr[period] = initSum / period;
    for (let i = period + 1; i < n; i++) {
      atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period;
    }

    // Step 3: Bands with ratcheting + stateful trend direction
    const upperBand = new Array(n).fill(0);
    const lowerBand = new Array(n).fill(0);
    const trendDir  = new Array(n).fill(1); // 1 = UP, -1 = DOWN

    for (let i = period; i < n; i++) {
      const hl2        = (highs[i] + lows[i]) / 2;
      const basicUpper = hl2 + multiplier * atr[i];
      const basicLower = hl2 - multiplier * atr[i];

      if (i === period) {
        upperBand[i] = basicUpper;
        lowerBand[i] = basicLower;
        trendDir[i]  = closes[i] >= basicLower ? 1 : -1;
      } else {
        // Lower band only moves up (locks in floor during uptrend)
        lowerBand[i] = closes[i - 1] >= lowerBand[i - 1]
          ? Math.max(basicLower, lowerBand[i - 1])
          : basicLower;

        // Upper band only moves down (locks in ceiling during downtrend)
        upperBand[i] = closes[i - 1] <= upperBand[i - 1]
          ? Math.min(basicUpper, upperBand[i - 1])
          : basicUpper;

        // Trend flips only when price closes through the active support/resistance
        if (trendDir[i - 1] === 1) {
          trendDir[i] = closes[i] >= lowerBand[i] ? 1 : -1;
        } else {
          trendDir[i] = closes[i] <= upperBand[i] ? -1 : 1;
        }
      }
    }

    const last    = n - 1;
    const trend   = trendDir[last] === 1 ? 'UP' : 'DOWN';
    const flipped = last > period && trendDir[last] !== trendDir[last - 1];

    return {
      trend,
      upperBand: +upperBand[last].toFixed(2),
      lowerBand: +lowerBand[last].toFixed(2),
      value:     trend === 'UP' ? +lowerBand[last].toFixed(2) : +upperBand[last].toFixed(2),
      flipped   // true on the first candle of a new trend
    };
  }
  // ─── VWAP ─────────────────────────────────────────────────────────

  /**
   * Volume Weighted Average Price — resets each trading day.
   * Uses only today's candles (date match) to compute intraday VWAP.
   * @param {Array} candles - [{date, open, high, low, close, volume}]
   * @returns {object|null} { vwap, upper1, lower1, upper2, lower2, pctFromVWAP }
   */
  static VWAP(candles) {
    if (!candles || candles.length === 0) return null;

    // Identify today's date from the last candle
    const lastDate = new Date(candles[candles.length - 1].date);
    const todayStr = `${lastDate.getFullYear()}-${String(lastDate.getMonth() + 1).padStart(2,'0')}-${String(lastDate.getDate()).padStart(2,'0')}`;

    // Filter only today's candles
    const todayCandles = candles.filter(c => {
      const d = new Date(c.date);
      const ds = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
      return ds === todayStr;
    });

    if (todayCandles.length === 0) return null;

    // Cumulative TP*V and Volume
    let cumTPV = 0, cumVol = 0;

    for (const c of todayCandles) {
      const tp = (c.high + c.low + c.close) / 3; // Typical Price
      cumTPV += tp * c.volume;
      cumVol += c.volume;
    }

    if (cumVol === 0) return null;
    const vwap = cumTPV / cumVol;

    // Standard deviation of typical prices from VWAP (for bands)
    let sumSqDev = 0;
    for (const c of todayCandles) {
      const tp = (c.high + c.low + c.close) / 3;
      sumSqDev += c.volume * Math.pow(tp - vwap, 2);
    }
    const sigma = Math.sqrt(sumSqDev / cumVol);

    const currentClose = candles[candles.length - 1].close;
    const pctFromVWAP = ((currentClose - vwap) / vwap) * 100;

    return {
      vwap: +vwap.toFixed(2),
      upper1: +(vwap + sigma).toFixed(2),
      lower1: +(vwap - sigma).toFixed(2),
      upper2: +(vwap + 2 * sigma).toFixed(2),
      lower2: +(vwap - 2 * sigma).toFixed(2),
      sigma: +sigma.toFixed(2),
      pctFromVWAP: +pctFromVWAP.toFixed(3),
      candleCount: todayCandles.length
    };
  }

  // ─── Candle Pattern ──────────────────────────────────────────────────────────

  /**
   * Detects the last two candles for high-probability price-action patterns.
   * Returns { pattern, direction, score } where score is ±1 or ±2.
   */
  static CandlePattern(candles) {
    if (!candles || candles.length < 2) {
      return { pattern: 'NONE', direction: 'NEUTRAL', score: 0 };
    }

    const curr = candles[candles.length - 1];
    const prev = candles[candles.length - 2];
    const currRange = curr.high - curr.low;
    if (currRange === 0) return { pattern: 'NONE', direction: 'NEUTRAL', score: 0 };

    const currBody  = Math.abs(curr.close - curr.open);
    const prevBody  = Math.abs(prev.close - prev.open);
    const upperWick = curr.high - Math.max(curr.close, curr.open);
    const lowerWick = Math.min(curr.close, curr.open) - curr.low;
    const currBull  = curr.close > curr.open;
    const prevBull  = prev.close > prev.open;

    // Bullish Engulfing: current bullish body completely wraps prior bearish body
    if (currBull && !prevBull &&
        curr.close >= prev.open && curr.open <= prev.close &&
        currBody >= prevBody * 0.8) {
      return { pattern: 'BULLISH_ENGULFING', direction: 'BULLISH', score: 2 };
    }

    // Bearish Engulfing: current bearish body completely wraps prior bullish body
    if (!currBull && prevBull &&
        curr.close <= prev.open && curr.open >= prev.close &&
        currBody >= prevBody * 0.8) {
      return { pattern: 'BEARISH_ENGULFING', direction: 'BEARISH', score: -2 };
    }

    // Bullish Pin Bar (Hammer): long lower wick rejecting downside, close in upper half
    if (lowerWick >= currBody * 2 &&
        upperWick <= currBody * 1.2 &&
        currBody >= currRange * 0.1 &&                   // not a doji
        (curr.close - curr.low) / currRange >= 0.55) {
      return { pattern: 'BULLISH_PIN_BAR', direction: 'BULLISH', score: 1 };
    }

    // Bearish Pin Bar (Shooting Star): long upper wick rejecting upside, close in lower half
    if (upperWick >= currBody * 2 &&
        lowerWick <= currBody * 1.2 &&
        currBody >= currRange * 0.1 &&
        (curr.high - curr.close) / currRange >= 0.55) {
      return { pattern: 'BEARISH_PIN_BAR', direction: 'BEARISH', score: -1 };
    }

    return { pattern: 'NONE', direction: 'NEUTRAL', score: 0 };
  }
}

export default TechnicalIndicators;
