/**
 * Signal Generator — scores and aggregates technical signals into
 * actionable BUY CALL / BUY PUT recommendations.
 *
 * Indicator philosophy (smart money + price action):
 *
 *   PRIMARY (trend structure)
 *   ── Supertrend (fixed stateful)  ±2  trend direction anchor
 *   ── EMA structure (price vs stack) ±2  trend alignment
 *   ── VWAP position                ±2  intraday institutional anchor
 *
 *   MOMENTUM CONFIRMATION
 *   ── RSI (momentum mode)          ±2  confirms trend strength, NOT reversal
 *   ── MACD (crossover + zone)      ±2  crossover = high conviction signal
 *
 *   PRICE ACTION
 *   ── Candle Pattern               ±2  engulfing / pin bar at key levels
 *
 *   SMART MONEY
 *   ── FII Bias                     ±2  institutional flow direction
 *   ── PCR                          ±1  options market sentiment proxy
 *
 *   FILTER
 *   ── Volume                       ±1  confirms that the move has participation
 *
 *   Max theoretical score: ±16
 *   Default trigger threshold: |score| ≥ 7  (≈ 44% of max)
 *   Regime-adjusted thresholds: 5 (trending) → 9 (high-volatile)
 */

import TechnicalIndicators from './indicators.js';
import { isFirstHour, isLastHour } from '../utils/date-utils.js';
import strategyConfig from '../../config/strategies.json' with { type: 'json' };

const cfg = strategyConfig.directional;

export class SignalGenerator {
  /**
   * Generate a signal from current candle data.
   * @param {Array}  candles - OHLCV candle array
   * @param {number} vix     - current India VIX
   * @param {object} context - { pcr, ivRank, niftyFutures, threshold }
   * @returns {object} { direction, score, signals, confidence, timestamp }
   */
  static generate(candles, vix = null, context = {}) {
    const params = context.params || cfg.indicators;
    const indicators = TechnicalIndicators.computeAll(candles, params);

    if (!indicators) {
      return { direction: 'NEUTRAL', score: 0, signals: [], confidence: 0, reason: 'Insufficient data' };
    }

    const signals = [];
    let totalScore = 0;
    const spot = indicators.currentClose;

    // ─── 1. Supertrend (±3) ───────────────────────────────────────────
    const st = indicators.supertrend;
    if (st) {
      const score = st.trend === 'UP' ? 3 : -3;
      signals.push({
        name: 'Supertrend',
        value: st.trend,
        direction: st.trend === 'UP' ? 'BULLISH' : 'BEARISH',
        score: Math.abs(score),
        reason: `Supertrend ${st.trend}`
      });
      totalScore += score;
    }

    // ─── 2. EMA Structure (±3) ──────────────────────────────────────────
    const { fast: emaFast, medium: emaMedium, slow: emaSlow } = indicators.ema;
    if (emaFast && emaMedium) {
      if (spot > emaFast && emaFast > emaMedium) {
        const score = (emaSlow && emaMedium > emaSlow) ? 3 : 2;
        signals.push({ name: 'EMA', value: 'Bullish', direction: 'BULLISH', score, reason: score === 3 ? '9 > 21 > 50 Stack' : '9 > 21 Alignment' });
        totalScore += score;
      } else if (spot < emaFast && emaFast < emaMedium) {
        const score = (emaSlow && emaMedium < emaSlow) ? -3 : -2;
        signals.push({ name: 'EMA', value: 'Bearish', direction: 'BEARISH', score: Math.abs(score), reason: score === -3 ? '9 < 21 < 50 Stack' : '9 < 21 Alignment' });
        totalScore += score;
      }
    }

    // ─── 3. VWAP (±2) ──────────────────────────────────────────────────
    const vwap = indicators.vwap;
    if (vwap) {
      const vwapScore = spot > vwap.vwap ? 2 : -2;
      signals.push({
        name: 'VWAP',
        value: spot > vwap.vwap ? 'Above' : 'Below',
        direction: spot > vwap.vwap ? 'BULLISH' : 'BEARISH',
        score: Math.abs(vwapScore),
        reason: `Price ${spot > vwap.vwap ? 'above' : 'below'} VWAP`
      });
      totalScore += vwapScore;
    }

    // ─── 4. RSI (±2) ───────────────────────────────────────────────────
    const rsi = indicators.rsi;
    if (rsi !== null) {
      if (rsi >= 55) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BULLISH', score: 2, reason: 'Bullish Momentum (RSI > 55)' });
        totalScore += 2;
      } else if (rsi <= 45) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BEARISH', score: -2, reason: 'Bearish Momentum (RSI < 45)' });
        totalScore -= 2;
      }
    }

    // ─── 5. MACD (±2) ──────────────────────────────────────────────────
    const macd = indicators.macd;
    if (macd) {
      if (macd.crossover || (macd.macd > macd.signal)) {
        signals.push({ name: 'MACD', value: 'Bull', direction: 'BULLISH', score: 2, reason: 'MACD Bullish' });
        totalScore += 2;
      } else if (macd.crossunder || (macd.macd < macd.signal)) {
        signals.push({ name: 'MACD', value: 'Bear', direction: 'BEARISH', score: -2, reason: 'MACD Bearish' });
        totalScore -= 2;
      }
    }

    // ─── 6. Futures Premium Proxy (±2) ──────────────────────────────────
    const futPrice = context.niftyFutures;
    if (futPrice) {
      const premium = futPrice - spot;
      let fpScore = 0;
      if (premium > 30) fpScore = 2;
      else if (premium < -20) fpScore = -2;

      if (fpScore !== 0) {
        signals.push({
          name: 'Futures Prem',
          value: premium.toFixed(1),
          direction: fpScore > 0 ? 'BULLISH' : 'BEARISH',
          score: Math.abs(fpScore),
          reason: `Smart Money Proxy: Premium is ${premium.toFixed(1)} pts`
        });
        totalScore += fpScore;
      }
    }

    // ─── 7. PCR (±2) ───────────────────────────────────────────────────
    const pcrVal = context.pcr;
    if (pcrVal !== undefined && pcrVal !== null) {
      let pcrScore = 0;
      if (pcrVal > 1.2) pcrScore = 2;
      else if (pcrVal < 0.8) pcrScore = -2;

      if (pcrScore !== 0) {
        signals.push({ name: 'PCR', value: pcrVal.toFixed(2), direction: pcrScore > 0 ? 'BULLISH' : 'BEARISH', score: 2, reason: `Sentiment: PCR ${pcrVal.toFixed(2)}` });
        totalScore += pcrScore;
      }
    }

    // ─── 8. Volume Surge (±2 if > 1.3x) ──────────────────────────────────
    const volRatio = indicators.volumeRatio || 1.0;
    if (volRatio >= 1.3) {
      const volScore = totalScore > 0 ? 2 : (totalScore < 0 ? -2 : 0);
      if (volScore !== 0) {
        signals.push({ name: 'Volume Surge', value: `${volRatio.toFixed(1)}x`, direction: volScore > 0 ? 'BULLISH' : 'BEARISH', score: 2, reason: 'High Volume Confirmation (>1.3x)' });
        totalScore += volScore;
      }
    }

    // ─── 9. Trap Check (Price Action) ──────────────────────────────────
    const cp = indicators.candlePattern;
    if (cp && cp.pattern !== 'NONE') {
      signals.push({ name: 'Pattern', value: cp.pattern, direction: cp.direction, score: Math.abs(cp.score), reason: cp.pattern });
      totalScore += cp.score;
    }

    // ─── Compile Result & VIX Adaptation ──────────────────────────────────
    let threshold = context.threshold || cfg.entryRules.minSignalScore;
    const regime = vix ? (vix > 22 ? 'NO_TRADE' : (vix > 18 ? 'AVOID' : (vix > 15 ? 'CAUTION' : 'NORMAL'))) : 'NORMAL';
    
    if (regime === 'NO_TRADE') {
      return { direction: 'NEUTRAL', score: totalScore, signals, reason: `VIX ${vix} too high (>22)` };
    }
    if (regime === 'AVOID') {
      threshold = 9; 
    }

    const absScore = Math.abs(totalScore);
    let direction = totalScore >= threshold ? 'BUY_CALL'
                    : totalScore <= -threshold ? 'BUY_PUT'
                    : 'NEUTRAL';

    // ─── Hard Veto Filters (v2.1) ───────────────────────────────────────────
    let filterReason = null;

    // 1. IV Rank Filter
    const ivRank = context.ivRank;
    if (direction !== 'NEUTRAL' && ivRank > 30) {
      filterReason = `IV Rank ${ivRank} > 30 (Overpriced)`;
      direction = 'NEUTRAL';
    }

    // 2. 75-Minute Trend Filter
    if (direction !== 'NEUTRAL' && context.candles75?.length >= 50) {
      const ema75 = TechnicalIndicators.computeAll(context.candles75, params)?.ema;
      if (ema75 && ema75.fast && ema75.medium) {
        const trend75 = ema75.fast > ema75.medium ? 'BULLISH' : 'BEARISH';
        const isHighConviction = absScore >= 12; // Conviction Override

        if (!isHighConviction && ((direction === 'BUY_CALL' && trend75 !== 'BULLISH') || 
            (direction === 'BUY_PUT' && trend75 !== 'BEARISH'))) {
          filterReason = `75m Trend mismatch (${trend75})`;
          direction = 'NEUTRAL';
        }
      }
    }

    // 3. VWAP Overextension (1.0% limit)
    if (direction !== 'NEUTRAL' && vwap) {
      const vwapDist = Math.abs(vwap.pctFromVWAP);
      if (vwapDist > 1.0) {
        filterReason = `Overextended from VWAP (${vwapDist.toFixed(2)}% > 1.0%)`;
        direction = 'NEUTRAL';
      }
    }

    // 4. ADX Filter
    if (direction !== 'NEUTRAL' && indicators.adx !== null) {
      const adxThreshold = context.adxThreshold || cfg.indicators.adx?.threshold || 20;
      const isHighConviction = absScore >= 9;
      if (indicators.adx < adxThreshold && !isHighConviction) {
        filterReason = `ADX ${indicators.adx.toFixed(1)} < ${adxThreshold} (Choppy)`;
        direction = 'NEUTRAL';
      }
    }

    const bullishCount = signals.filter(s => s.direction === 'BULLISH').length;
    const bearishCount = signals.filter(s => s.direction === 'BEARISH').length;
    const confirmations = direction === 'BUY_CALL' ? bullishCount
                        : direction === 'BUY_PUT' ? bearishCount : 0;

    const MAX_SCORE = 17;
    const confidence = Math.min(100, (absScore / MAX_SCORE) * 100);

    return {
      direction,
      score: totalScore,
      absScore,
      threshold,
      confirmations,
      confidence: confidence.toFixed(0),
      signals,
      reason: direction === 'NEUTRAL' ? (filterReason || `Score ${absScore} < ${threshold}`) : 'Strategy Approved',
      indicators: {
        rsi: indicators.rsi?.toFixed(1),
        supertrend: indicators.supertrend?.trend,
        vwap: vwap?.vwap,
        adx: indicators.adx?.toFixed(1),
        volumeRatio: volRatio.toFixed(1)
      },
      vix,
      regime,
      timestamp: indicators.timestamp
    };
  }
}

export default SignalGenerator;
