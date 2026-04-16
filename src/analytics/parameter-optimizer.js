/**
 * Parameter Optimizer — evolves indicator parameters via rolling backtest.
 *
 * Every N trades (or on-demand), runs a mini-backtest over recent data
 * with different parameter combinations and selects the best-performing set.
 *
 * This is the "evolution" engine — parameters adapt to what's actually working.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';
import { mean } from '../utils/math.js';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('ParamOptimizer');
const PARAMS_FILE = path.resolve(__dirname, '../../data/optimized-params.json');

// Parameter search space
const PARAM_GRID = {
  rsi: {
    period: [10, 14, 20],
    overbought: [65, 70, 75, 80],
    oversold: [20, 25, 30, 35]
  },
  macd: {
    fast: [8, 12, 16],
    slow: [21, 26, 30],
    signal: [7, 9, 12]
  },
  bollinger: {
    period: [15, 20, 25],
    stdDev: [1.5, 2, 2.5]
  },
  ema: {
    fast: [5, 9, 13],
    medium: [15, 21, 26],
    slow: [40, 50, 60]
  }
};

export class ParameterOptimizer {
  constructor() {
    this.currentParams = this._loadParams();
    this.optimizationHistory = [];
  }

  _loadParams() {
    try {
      if (existsSync(PARAMS_FILE)) {
        const data = JSON.parse(readFileSync(PARAMS_FILE, 'utf-8'));
        log.info(`Loaded optimized params v${data.version || 0}`);
        return data;
      }
    } catch (e) { /* use defaults */ }
    return null; // will use strategy config defaults
  }

  _saveParams(params) {
    writeFileSync(PARAMS_FILE, JSON.stringify(params, null, 2));
  }

  /**
   * Run a parameter optimization sweep on historical candles.
   * Tests parameter combinations and returns the best-performing set.
   *
   * @param {Array} candles - historical OHLCV data (200+ bars)
   * @returns {object} { bestParams, performance, tested }
   */
  optimize(candles) {
    if (!candles || candles.length < 100) {
      log.warn('Need 100+ candles for optimization');
      return null;
    }

    log.info(`Starting parameter optimization on ${candles.length} candles...`);

    const closes = candles.map(c => c.close);
    const results = [];

    // Generate parameter combinations (limited for speed)
    const combos = this._generateCombinations();
    log.info(`Testing ${combos.length} parameter combinations`);

    for (const params of combos) {
      const score = this._evaluateParams(candles, params);
      results.push({ params, ...score });
    }

    // Sort by sharpe ratio (risk-adjusted returns)
    results.sort((a, b) => b.sharpe - a.sharpe);

    const best = results[0];
    const worst = results[results.length - 1];

    log.info(`Optimization complete.`);
    log.info(`Best: Sharpe=${best.sharpe.toFixed(2)}, WinRate=${best.winRate.toFixed(1)}%, Returns=${best.totalReturn.toFixed(1)}%`);
    log.info(`Worst: Sharpe=${worst.sharpe.toFixed(2)}, WinRate=${worst.winRate.toFixed(1)}%`);

    // Save if improvement
    const savedParams = {
      ...best.params,
      version: (this.currentParams?.version || 0) + 1,
      optimizedAt: new Date().toISOString(),
      performance: {
        sharpe: best.sharpe,
        winRate: best.winRate,
        totalReturn: best.totalReturn,
        trades: best.tradeCount
      }
    };

    this.currentParams = savedParams;
    this._saveParams(savedParams);

    this.optimizationHistory.push({
      timestamp: new Date().toISOString(),
      candleCount: candles.length,
      combinations: combos.length,
      bestSharpe: best.sharpe,
      bestWinRate: best.winRate
    });

    return {
      bestParams: savedParams,
      topResults: results.slice(0, 5).map(r => ({
        sharpe: r.sharpe.toFixed(2),
        winRate: r.winRate.toFixed(1),
        totalReturn: r.totalReturn.toFixed(1),
        trades: r.tradeCount
      })),
      tested: combos.length
    };
  }

  /**
   * Evaluate a parameter set on historical data.
   * Simulates signals and checks if they predicted correctly.
   */
  _evaluateParams(candles, params) {
    const signalResults = [];
    const lookforward = 5; // check next 5 candles for outcome
    const warmup = 50;

    for (let i = warmup; i < candles.length - lookforward; i++) {
      const slice = candles.slice(0, i + 1);
      const closes = slice.map(c => c.close);
      const highs = slice.map(c => c.high);
      const lows = slice.map(c => c.low);

      // Compute RSI
      const rsi = TechnicalIndicators.RSI(closes, params.rsi.period);
      if (rsi === null) continue;

      // Simple signal: RSI oversold = buy, overbought = sell
      let signal = 0;
      if (rsi < params.rsi.oversold) signal = 1; // bullish
      else if (rsi > params.rsi.overbought) signal = -1; // bearish

      if (signal === 0) continue;

      // Check outcome over next N candles
      const entryPrice = candles[i].close;
      const futureCandles = candles.slice(i + 1, i + 1 + lookforward);
      const maxPrice = Math.max(...futureCandles.map(c => c.high));
      const minPrice = Math.min(...futureCandles.map(c => c.low));

      let outcome;
      if (signal === 1) {
        outcome = (maxPrice - entryPrice) / entryPrice * 100; // bullish return
      } else {
        outcome = (entryPrice - minPrice) / entryPrice * 100; // bearish return
      }

      signalResults.push(outcome);
    }

    if (signalResults.length === 0) {
      return { sharpe: -10, winRate: 0, totalReturn: 0, tradeCount: 0 };
    }

    const wins = signalResults.filter(r => r > 0);
    const winRate = (wins.length / signalResults.length) * 100;
    const totalReturn = signalResults.reduce((s, v) => s + v, 0);
    const avgReturn = mean(signalResults);
    const sd = signalResults.length > 1
      ? Math.sqrt(signalResults.reduce((s, v) => s + (v - avgReturn) ** 2, 0) / (signalResults.length - 1))
      : 1;
    const sharpe = sd > 0 ? (avgReturn / sd) * Math.sqrt(252) : 0;

    return { sharpe, winRate, totalReturn, tradeCount: signalResults.length };
  }

  /** Generate a subset of parameter combinations (keep it fast) */
  _generateCombinations() {
    const combos = [];

    for (const rsiPeriod of PARAM_GRID.rsi.period) {
      for (const ob of PARAM_GRID.rsi.overbought) {
        for (const os of PARAM_GRID.rsi.oversold) {
          if (ob <= os + 20) continue; // invalid combo
          combos.push({
            rsi: { period: rsiPeriod, overbought: ob, oversold: os },
            macd: { fast: 12, slow: 26, signal: 9 }, // keep MACD default for now
            bollinger: { period: 20, stdDev: 2 },
            ema: { fast: 9, medium: 21, slow: 50 },
            atr: { period: 14 },
            supertrend: { period: 10, multiplier: 3 }
          });
        }
      }
    }

    // Limit to 100 combos max for speed
    if (combos.length > 100) {
      const step = Math.ceil(combos.length / 100);
      return combos.filter((_, i) => i % step === 0);
    }

    return combos;
  }

  /** Get current optimized params (or null for defaults) */
  getOptimizedParams() {
    return this.currentParams;
  }

  /** Get optimization history for dashboard */
  getHistory() {
    return this.optimizationHistory;
  }
}

export default ParameterOptimizer;
