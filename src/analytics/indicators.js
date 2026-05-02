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

    // Optimization: Only use the last 500 candles for indicator calculations.
    // This prevents O(N^2) complexity as the backtest progresses.
    // 500 candles = 500 mins = 8.3 hours, which covers a full trading day.
    const lookback = 500;
    const computeCandles = candles.length > lookback ? candles.slice(-lookback) : candles;

    const n = computeCandles.length;
    const closes = new Float64Array(n);
    const highs = new Float64Array(n);
    const lows = new Float64Array(n);
    const volumes = new Float64Array(n);

    for (let i = 0; i < n; i++) {
      const c = computeCandles[i];
      closes[i] = c.close;
      highs[i] = c.high;
      lows[i] = c.low;
      volumes[i] = c.volume || 0;
    }

    const result = {
      rsi: params.rsi ? this.RSI(closes, params.rsi.period) : null,
      macd: params.macd ? this.MACD(closes, params.macd.fast, params.macd.slow, params.macd.signal) : null,
      bollinger: params.bollinger ? this.BollingerBands(closes, params.bollinger.period, params.bollinger.stdDev) : null,
      ema: params.ema ? {
        fast: this.EMA(closes, params.ema.fast),
        medium: this.EMA(closes, params.ema.medium),
        slow: this.EMA(closes, params.ema.slow)
      } : null,
      atr: params.atr ? this.ATR(highs, lows, closes, params.atr.period) : null,
      adx: params.adx ? this.ADX(highs, lows, closes, params.adx.period) : null,
      supertrend: params.supertrend ? this.Supertrend(highs, lows, closes, params.supertrend.period, params.supertrend.multiplier) : null,
      vwap: params.vwap?.enabled ? this.VWAP(computeCandles) : null,
      candlePattern: this.CandlePattern(computeCandles),
      volumeAvg: this.SMA(volumes, 20),
      currentVolume: volumes[volumes.length - 1],
      currentClose: closes[closes.length - 1],
      previousClose: closes[closes.length - 2],
      timestamp: computeCandles[computeCandles.length - 1].date,
      smc: this.detectSMC(computeCandles),
      mtf: this.analyzeMTF(computeCandles)
    };

    const rsis = params.rsi ? this.RSISeries(closes, params.rsi.period) : [];
    
    result.rsi = rsis[rsis.length - 1] || null;
    result.rsi_prev = rsis[rsis.length - 6] || null; // Compare against 5 bars ago for divergence

    result.volumeRatio = (result.volumeAvg > 0 && result.currentVolume > 0)
      ? result.currentVolume / result.volumeAvg
      : 1.0; // Default to neutral if volume is missing (e.g. Spot Indices)
    
    return result;
  }

  /**
   * Resample candles from a smaller timeframe to a larger one.
   * e.g., 5m -> 75m
   * @param {Array} candles - source candles
   * @param {number} multiplier - e.g., 15 for 5m -> 75m
   */
  static resample(candles, multiplier) {
    if (!candles || candles.length < multiplier) return [];
    
    const resampled = [];
    for (let i = 0; i < candles.length; i += multiplier) {
      const chunk = candles.slice(i, i + multiplier);
      if (chunk.length === 0) break;
      
      const first = chunk[0];
      const last = chunk[chunk.length - 1];
      
      resampled.push({
        date: first.date,
        open: first.open,
        high: Math.max(...chunk.map(c => c.high)),
        low: Math.min(...chunk.map(c => c.low)),
        close: last.close,
        volume: chunk.reduce((sum, c) => sum + (c.volume || 0), 0)
      });
    }
    return resampled;
  }

  // ─── RSI ────────────────────────────────────────────────────────────────────

  static RSI(closes, period = 14) {
    const rsis = this.RSISeries(closes, period);
    return rsis.length > 0 ? rsis[rsis.length - 1] : null;
  }

  static RSISeries(closes, period = 14) {
    if (closes.length < period + 1) return [];

    const gains = [];
    const losses = [];

    for (let i = 1; i < closes.length; i++) {
        const diff = closes[i] - closes[i - 1];
        gains.push(diff > 0 ? diff : 0);
        losses.push(diff < 0 ? Math.abs(diff) : 0);
    }

    let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
    let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;

    const rsi = new Array(period).fill(null);
    
    let rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
    rsi.push(100 - (100 / (1 + rs)));

    for (let i = period; i < gains.length; i++) {
        avgGain = (avgGain * (period - 1) + gains[i]) / period;
        avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
        rs = avgLoss === 0 ? 100 : avgGain / avgLoss;
        rsi.push(100 - (100 / (1 + rs)));
    }

    return rsi;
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

  // ─── ADX (Average Directional Index) ───────────────────────────────────────

  /**
   * Average Directional Index — measures trend strength (0-100).
   * > 25 = trending, < 20 = rangebound/choppy.
   */
  static ADX(highs, lows, closes, period = 14) {
    if (highs.length < period * 2 + 1) return null;

    const n = highs.length;
    const plusDM = new Array(n).fill(0);
    const minusDM = new Array(n).fill(0);
    const tr = new Array(n).fill(0);

    for (let i = 1; i < n; i++) {
      const upMove = highs[i] - highs[i - 1];
      const downMove = lows[i - 1] - lows[i];

      if (upMove > downMove && upMove > 0) plusDM[i] = upMove;
      if (downMove > upMove && downMove > 0) minusDM[i] = downMove;

      tr[i] = Math.max(
        highs[i] - lows[i],
        Math.abs(highs[i] - closes[i - 1]),
        Math.abs(lows[i] - closes[i - 1])
      );
    }

    // Wilder's Smoothing
    const smooth = (data, p) => {
      const smoothed = new Array(data.length).fill(0);
      let sum = 0;
      for (let i = 1; i <= p; i++) sum += data[i];
      smoothed[p] = sum;
      for (let i = p + 1; i < data.length; i++) {
        smoothed[i] = smoothed[i - 1] - (smoothed[i - 1] / p) + data[i];
      }
      return smoothed;
    };

    const sTR = smooth(tr, period);
    const sPlusDM = smooth(plusDM, period);
    const sMinusDM = smooth(minusDM, period);

    const dx = new Array(n).fill(0);
    for (let i = period; i < n; i++) {
      const plusDI = (sPlusDM[i] / sTR[i]) * 100;
      const minusDI = (sMinusDM[i] / sTR[i]) * 100;
      dx[i] = Math.abs(plusDI - minusDI) / (plusDI + minusDI) * 100;
    }

    let adxSum = 0;
    for (let i = n - period; i < n; i++) adxSum += dx[i];
    return adxSum / period;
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

    const lastCandle = candles[candles.length - 1];
    const lastDay = (lastCandle.date instanceof Date) ? lastCandle.date.getUTCDate() : new Date(lastCandle.date).getUTCDate();

    // Optimized: Scan backwards to find the start of the current day
    let startIndex = candles.length - 1;
    while (startIndex >= 0) {
      const c = candles[startIndex];
      const cDay = (c.date instanceof Date) ? c.date.getUTCDate() : new Date(c.date).getUTCDate();
      if (cDay !== lastDay) break;
      startIndex--;
    }
    
    const todayCandles = candles.slice(startIndex + 1);
    if (todayCandles.length === 0) return null;

    // Single-pass calculation for VWAP and Sigma (Variance)
    // Using formula: Var(X) = E[X^2] - (E[X])^2
    let cumTPV = 0;
    let cumTPV2 = 0; // Cumulative Typical Price squared * Volume
    let cumVol = 0;

    for (const c of todayCandles) {
      const tp = (c.high + c.low + c.close) / 3;
      const vol = c.volume || 0;
      
      cumTPV += tp * vol;
      cumTPV2 += (tp * tp) * vol;
      cumVol += vol;
    }

    // Synthetic VWAP Fallback: If total volume is 0 (e.g. Nifty Spot index),
    // treat each candle as having volume = 1 to provide a "Cumulative Average Price"
    if (cumVol === 0) {
      cumTPV = 0;
      cumTPV2 = 0;
      for (const c of todayCandles) {
        const tp = (c.high + c.low + c.close) / 3;
        cumTPV += tp;
        cumTPV2 += (tp * tp);
      }
      cumVol = todayCandles.length;
    }

    const vwap = cumTPV / cumVol;
    
    // Variance = E[X^2] - (E[X])^2
    const meanX2 = cumTPV2 / cumVol;
    const variance = Math.max(0, meanX2 - (vwap * vwap));
    const sigma = Math.sqrt(variance);

    const currentClose = lastCandle.close;
    const pctFromVWAP = ((currentClose - vwap) / vwap) * 100;

    return {
      vwap: +vwap.toFixed(2),
      upper1: +(vwap + sigma).toFixed(2),
      lower1: +(vwap - sigma).toFixed(2),
      upper2: +(vwap + 2 * sigma).toFixed(2),
      lower2: +(vwap - 2 * sigma).toFixed(2),
      sigma: +sigma.toFixed(2),
      pctFromVWAP: +pctFromVWAP.toFixed(3),
      candleCount: todayCandles.length,
      isSynthetic: (lastCandle.volume === 0 || !lastCandle.volume)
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

    // 1. Doji (Indecision)
    if (currBody <= currRange * 0.1) {
      return { pattern: 'DOJI', direction: 'NEUTRAL', score: 0 };
    }

    // 2. Marubozu (Strong Momentum)
    if (currBody >= currRange * 0.9) {
      const dir = currBull ? 'BULLISH' : 'BEARISH';
      return { pattern: `${dir}_MARUBOZU`, direction: dir, score: currBull ? 2 : -2 };
    }

    // 3. Harami (Inside Bar - Reversal/Contraction)
    if (curr.high <= prev.high && curr.low >= prev.low) {
      const dir = currBull ? 'BULLISH' : 'BEARISH';
      return { pattern: 'HARAMI', direction: dir, score: currBull ? 1 : -1 };
    }

    // 4. Bullish Engulfing
    if (currBull && !prevBull &&
        curr.close >= prev.open && curr.open <= prev.close &&
        currBody >= prevBody * 0.8) {
      return { pattern: 'BULLISH_ENGULFING', direction: 'BULLISH', score: 2 };
    }

    // 5. Bearish Engulfing
    if (!currBull && prevBull &&
        curr.close <= prev.open && curr.open >= prev.close &&
        currBody >= prevBody * 0.8) {
      return { pattern: 'BEARISH_ENGULFING', direction: 'BEARISH', score: -2 };
    }

    // 6. Bullish Pin Bar (Hammer)
    if (lowerWick >= currBody * 2 &&
        upperWick <= currBody * 1.2 &&
        (curr.close - curr.low) / currRange >= 0.55) {
      return { pattern: 'BULLISH_PIN_BAR', direction: 'BULLISH', score: 1 };
    }

    // 7. Bearish Pin Bar (Shooting Star)
    if (upperWick >= currBody * 2 &&
        lowerWick <= currBody * 1.2 &&
        (curr.high - curr.close) / currRange >= 0.55) {
      return { pattern: 'BEARISH_PIN_BAR', direction: 'BEARISH', score: -1 };
    }

    return { pattern: 'NONE', direction: 'NEUTRAL', score: 0 };
  }

  /**
   * Find recent swing highs and lows (Pivots).
   * @param {Array} candles
   * @param {number} leftBars - bars to left of pivot
   * @param {number} rightBars - bars to right
   */
  static findPivots(candles, leftBars = 2, rightBars = 1) {
    if (candles.length < leftBars + rightBars + 1) return null;
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const n = candles.length;

    let pivotHigh = null;
    let pivotLow = null;

    // Scan backwards for latest high pivot
    for (let i = n - 1 - rightBars; i >= leftBars; i--) {
      const val = highs[i];
      let isPivot = true;
      for (let l = 1; l <= leftBars; l++) if (highs[i - l] >= val) { isPivot = false; break; }
      for (let r = 1; r <= rightBars; r++) if (highs[i + r] > val) { isPivot = false; break; }
      if (isPivot) { pivotHigh = val; break; }
    }

    // Scan backwards for latest low pivot
    for (let i = n - 1 - rightBars; i >= leftBars; i--) {
      const val = lows[i];
      let isPivot = true;
      for (let l = 1; l <= leftBars; l++) if (lows[i - l] <= val) { isPivot = false; break; }
      for (let r = 1; r <= rightBars; r++) if (lows[i + r] < val) { isPivot = false; break; }
      if (isPivot) { pivotLow = val; break; }
    }

    return { pivotHigh, pivotLow };
  }

  // ─── Smart Money Concepts (SMC) ──────────────────────────────────────────────
  
  /**
   * Detect SMC setups: FVG, Order Blocks, and Structure.
   * Scans across multiple timeframes (MTF).
   * @param {Array} candles - Base OHLCV array (1m)
   */
  static detectSMC(candles) {
    if (candles.length < 50) return null;
    
    // 1. Analyze Base Timeframe (1m)
    const smc1m = this._detectSMCSingle(candles);
    
    // 2. Analyze Execution Timeframe (15m)
    const candles15m = this.resample(candles, 15);
    const smc15m = this._detectSMCSingle(candles15m);
    
    // 3. Nested FVG Detection
    let nestedFvg = null;
    if (smc1m.fvg && smc15m.fvg) {
      // Check if 1m FVG is within 15m FVG price range
      const f1 = smc1m.fvg;
      const f15 = smc15m.fvg;
      if (f1.type === f15.type && f1.bottom >= f15.bottom && f1.top <= f15.top) {
        nestedFvg = { ...f1, timeframe: 'NESTED (1m in 15m)' };
      }
    }

    return {
      ...smc1m,
      tf15m: smc15m,
      nestedFvg,
      // MTF Structure Verification
      structureAlignment: smc1m.msb === smc15m.msb ? smc1m.msb : 'MIXED'
    };
  }

  /** Internal helper for single-timeframe SMC */
  static _detectSMCSingle(candles) {
    if (candles.length < 20) return { fvg: null, ob: null, msb: 'NEUTRAL', choch: false };
    
    const fvgs = [];
    const obs = [];
    const lastIdx = candles.length - 1;
    
    // 1. Detect FVGs in the last 50 bars
    for (let i = Math.max(0, lastIdx - 50); i <= lastIdx - 2; i++) {
      const c1 = candles[i];
      const c2 = candles[i + 1];
      const c3 = candles[i + 2];
      
      // Bullish FVG (Gap up)
      if (c3.low > c1.high && c2.close > c2.open) {
        fvgs.push({ 
          type: 'BULLISH', 
          top: c3.low, 
          bottom: c1.high, 
          mitigated: candles.slice(i + 3).some(c => c.low <= c1.high),
          time: c3.date 
        });
      }
      // Bearish FVG (Gap down)
      else if (c3.high < c1.low && c2.close < c2.open) {
        fvgs.push({ 
          type: 'BEARISH', 
          top: c1.low, 
          bottom: c3.high, 
          mitigated: candles.slice(i + 3).some(c => c.high >= c1.low),
          time: c3.date 
        });
      }
    }

    // 2. Detect Order Blocks (The candle before the FVG-creating impulse)
    for (const fvg of fvgs) {
      if (fvg.mitigated) continue;
      const fvgIdx = candles.findIndex(c => c.date === fvg.time);
      if (fvgIdx < 2) continue;
      
      const ob = candles[fvgIdx - 2];
      obs.push({
        type: fvg.type === 'BULLISH' ? 'DEMAND' : 'SUPPLY',
        high: ob.high,
        low: ob.low,
        time: ob.date,
        mitigated: candles.slice(fvgIdx).some(c => fvg.type === 'BULLISH' ? c.low <= ob.low : c.high >= ob.high)
      });
    }

    // 3. Market Structure Break (MSB / BOS) and CHoCH
    const pivots = this.findPivots(candles, 5, 2);
    const curr = candles[lastIdx];
    let msb = 'NEUTRAL';
    let choch = false;

    if (pivots) {
      if (curr.close > pivots.pivotHigh) msb = 'BULLISH';
      else if (curr.close < pivots.pivotLow) msb = 'BEARISH';
      
      // CHoCH detection (Simple: MSB against previous trend)
      const prevC = candles[lastIdx - 1];
      const prevPivots = this.findPivots(candles.slice(0, -1), 5, 2);
      if (prevPivots) {
        if (msb === 'BULLISH' && prevC.close < prevPivots.pivotLow) choch = true;
        if (msb === 'BEARISH' && prevC.close > prevPivots.pivotHigh) choch = true;
      }
    }

    return { 
      fvg: fvgs.filter(f => !f.mitigated).pop() || null, 
      ob: obs.filter(o => !o.mitigated).pop() || null, 
      msb, 
      choch 
    };
  }

  /**
   * Analyze MTF Candlestick Alignment (1m, 15m, 75m)
   */
  static analyzeMTF(candles) {
    const cp1m = this.CandlePattern(candles);
    const cp15m = this.CandlePattern(this.resample(candles, 15));
    const cp75m = this.CandlePattern(this.resample(candles, 75));

    return {
      m1: cp1m,
      m15: cp15m,
      m75: cp75m,
      alignment: (cp1m.direction === cp15m.direction && cp15m.direction === cp75m.direction) ? cp1m.direction : 'MIXED'
    };
  }
}

export default TechnicalIndicators;
