/**
 * Signal Generator — scores and aggregates technical signals into
 * actionable BUY CALL / BUY PUT recommendations.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';
import { isFirstHour, isLastHour } from '../utils/date-utils.js';
import strategyConfig from '../../config/strategies.json' with { type: 'json' };

const log = createLogger('Signals');
const cfg = strategyConfig.directional;

/**
 * Signal strengths:
 * - Each indicator contributes a score of -2 to +2
 * - Positive = bullish (buy call), Negative = bearish (buy put)
 * - Total score |7|+ triggers a trade signal
 */
export class SignalGenerator {
  /**
   * Generate a signal from current candle data.
   * @param {Array} candles - OHLCV candle array
   * @param {number} vix - current India VIX
   * @returns {object} { direction, score, signals, confidence, timestamp }
   */
  static generate(candles, vix = null) {
    const params = cfg.indicators;
    const indicators = TechnicalIndicators.computeAll(candles, params);

    if (!indicators) {
      return { direction: 'NEUTRAL', score: 0, signals: [], confidence: 0, reason: 'Insufficient data' };
    }

    const signals = [];
    let totalScore = 0;

    // ─── RSI Signal ──────────────────────────────────────────────────────
    const rsi = indicators.rsi;
    if (rsi !== null) {
      if (rsi < params.rsi.oversold) {
        const strength = rsi < 25 ? 2 : 1;
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BULLISH', score: strength, reason: `RSI oversold at ${rsi.toFixed(1)}` });
        totalScore += strength;
      } else if (rsi > params.rsi.overbought) {
        const strength = rsi > 75 ? -2 : -1;
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BEARISH', score: strength, reason: `RSI overbought at ${rsi.toFixed(1)}` });
        totalScore += strength;
      } else {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'NEUTRAL', score: 0, reason: 'RSI in neutral zone' });
      }
    }

    // ─── MACD Signal ─────────────────────────────────────────────────────
    const macd = indicators.macd;
    if (macd) {
      if (macd.crossover) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BULLISH', score: 2, reason: 'MACD bullish crossover' });
        totalScore += 2;
      } else if (macd.crossunder) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BEARISH', score: -2, reason: 'MACD bearish crossunder' });
        totalScore -= 2;
      } else if (macd.histogram > 0 && macd.histogram > macd.prevHistogram) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BULLISH', score: 1, reason: 'MACD histogram rising' });
        totalScore += 1;
      } else if (macd.histogram < 0 && macd.histogram < macd.prevHistogram) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BEARISH', score: -1, reason: 'MACD histogram falling' });
        totalScore -= 1;
      } else {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'NEUTRAL', score: 0, reason: 'MACD neutral' });
      }
    }

    // ─── Bollinger Bands ─────────────────────────────────────────────────
    const bb = indicators.bollinger;
    if (bb) {
      if (bb.pctB < 0) {
        signals.push({ name: 'BB', value: `%B:${bb.pctB.toFixed(2)}`, direction: 'BULLISH', score: 2, reason: 'Price below lower Bollinger Band' });
        totalScore += 2;
      } else if (bb.pctB < 0.2) {
        signals.push({ name: 'BB', value: `%B:${bb.pctB.toFixed(2)}`, direction: 'BULLISH', score: 1, reason: 'Price near lower Bollinger Band' });
        totalScore += 1;
      } else if (bb.pctB > 1) {
        signals.push({ name: 'BB', value: `%B:${bb.pctB.toFixed(2)}`, direction: 'BEARISH', score: -2, reason: 'Price above upper Bollinger Band' });
        totalScore -= 2;
      } else if (bb.pctB > 0.8) {
        signals.push({ name: 'BB', value: `%B:${bb.pctB.toFixed(2)}`, direction: 'BEARISH', score: -1, reason: 'Price near upper Bollinger Band' });
        totalScore -= 1;
      } else {
        signals.push({ name: 'BB', value: `%B:${bb.pctB.toFixed(2)}`, direction: 'NEUTRAL', score: 0, reason: 'Price within Bollinger Bands' });
      }
    }

    // ─── EMA Trend ───────────────────────────────────────────────────────
    const { fast: emaFast, medium: emaMedium, slow: emaSlow } = indicators.ema;
    if (emaFast && emaMedium && emaSlow) {
      if (emaFast > emaMedium && emaMedium > emaSlow) {
        signals.push({ name: 'EMA', value: `${emaFast.toFixed(0)}>${emaMedium.toFixed(0)}>${emaSlow.toFixed(0)}`, direction: 'BULLISH', score: 1, reason: 'EMAs in bullish alignment' });
        totalScore += 1;
      } else if (emaFast < emaMedium && emaMedium < emaSlow) {
        signals.push({ name: 'EMA', value: `${emaFast.toFixed(0)}<${emaMedium.toFixed(0)}<${emaSlow.toFixed(0)}`, direction: 'BEARISH', score: -1, reason: 'EMAs in bearish alignment' });
        totalScore -= 1;
      } else {
        signals.push({ name: 'EMA', value: 'mixed', direction: 'NEUTRAL', score: 0, reason: 'EMAs mixed' });
      }
    }

    // ─── Supertrend ──────────────────────────────────────────────────────
    const st = indicators.supertrend;
    if (st) {
      const score = st.trend === 'UP' ? 1 : -1;
      signals.push({ name: 'Supertrend', value: st.trend, direction: st.trend === 'UP' ? 'BULLISH' : 'BEARISH', score, reason: `Supertrend ${st.trend}` });
      totalScore += score;
    }

    // ─── Volume Confirmation ─────────────────────────────────────────────
    if (indicators.volumeRatio > cfg.entryRules.minVolumeMultiple) {
      const volScore = totalScore > 0 ? 1 : totalScore < 0 ? -1 : 0;
      signals.push({ name: 'Volume', value: `${indicators.volumeRatio.toFixed(1)}x`, direction: volScore > 0 ? 'BULLISH' : volScore < 0 ? 'BEARISH' : 'NEUTRAL', score: volScore, reason: `Volume ${indicators.volumeRatio.toFixed(1)}x above average` });
      totalScore += volScore;
    }

    // ─── Compile Result ──────────────────────────────────────────────────
    const absScore = Math.abs(totalScore);
    const direction = totalScore >= cfg.entryRules.minSignalScore ? 'BUY_CALL'
      : totalScore <= -cfg.entryRules.minSignalScore ? 'BUY_PUT'
      : 'NEUTRAL';

    const bullishCount = signals.filter(s => s.direction === 'BULLISH').length;
    const bearishCount = signals.filter(s => s.direction === 'BEARISH').length;
    const confirmations = direction === 'BUY_CALL' ? bullishCount : direction === 'BUY_PUT' ? bearishCount : 0;

    // ─── Time Filters ────────────────────────────────────────────────────
    let timeFilter = null;
    if (cfg.entryRules.avoidFirstHour && isFirstHour()) {
      timeFilter = 'Avoiding first hour of trading';
    }
    if (cfg.entryRules.avoidLastHour && isLastHour()) {
      timeFilter = 'Avoiding last hour of trading';
    }

    const confidence = Math.min(100, (absScore / 12) * 100); // 12 is max possible score

    return {
      direction,
      score: totalScore,
      absScore,
      confidence: confidence.toFixed(0),
      confirmations,
      signals,
      indicators: {
        rsi: indicators.rsi?.toFixed(1),
        macd: indicators.macd?.histogram?.toFixed(2),
        bbPctB: indicators.bollinger?.pctB?.toFixed(2),
        atr: indicators.atr?.toFixed(1),
        supertrend: indicators.supertrend?.trend,
        volumeRatio: indicators.volumeRatio?.toFixed(1)
      },
      vix,
      timeFilter,
      timestamp: indicators.timestamp,
      spot: indicators.currentClose
    };
  }
}

export default SignalGenerator;
