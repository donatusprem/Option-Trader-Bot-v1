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
      crossover: macdLine[len - 2] < signalLine[signalLine.length - 2] &&
                 macdLine[len - 1] > signalLine[signalLine.length - 1],
      crossunder: macdLine[len - 2] > signalLine[signalLine.length - 2] &&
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

  static Supertrend(highs, lows, closes, period = 10, multiplier = 3) {
    const atrValues = [];
    let atr = 0;

    // Compute rolling ATR
    for (let i = 1; i < highs.length; i++) {
      const tr = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
      if (i <= period) {
        atr = (atr * (i - 1) + tr) / i;
      } else {
        atr = (atr * (period - 1) + tr) / period;
      }
      atrValues.push(atr);
    }

    const n = closes.length;
    if (n < period + 1) return null;

    const hl2 = (highs[n - 1] + lows[n - 1]) / 2;
    const currentATR = atrValues[atrValues.length - 1];
    const upperBand = hl2 + multiplier * currentATR;
    const lowerBand = hl2 - multiplier * currentATR;

    // Simplified: compare close to bands
    const trend = closes[n - 1] > lowerBand ? 'UP' : 'DOWN';

    return {
      trend,
      upperBand,
      lowerBand,
      value: trend === 'UP' ? lowerBand : upperBand
    };
  }
}

export default TechnicalIndicators;
