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
   * @param {object} context - { pcr, fiiBias, threshold } from regime / options chain
   * @returns {object} { direction, score, signals, confidence, timestamp }
   */
  static generate(candles, vix = null, context = {}) {
    const params     = context.params || cfg.indicators;
    const indicators = TechnicalIndicators.computeAll(candles, params);

    if (!indicators) {
      return { direction: 'NEUTRAL', score: 0, signals: [], confidence: 0, reason: 'Insufficient data' };
    }

    const signals    = [];
    let   totalScore = 0;

    // ─── 1. Supertrend (Primary — ±2, bonus +1 on fresh flip) ───────────
    const st = indicators.supertrend;
    if (st) {
      const base  = st.trend === 'UP' ? 2 : -2;
      const bonus = st.flipped ? (base > 0 ? 1 : -1) : 0; // fresh reversal = stronger
      const score = base + bonus;
      const label = st.flipped ? `${st.trend} ⚡FLIP` : st.trend;
      signals.push({
        name:      'Supertrend',
        value:     label,
        direction: st.trend === 'UP' ? 'BULLISH' : 'BEARISH',
        score,
        reason:    st.flipped
          ? `Supertrend just flipped ${st.trend} — high-conviction reversal`
          : `Supertrend ${st.trend} (support: ${st.value})`
      });
      totalScore += score;
    }

    // ─── 2. EMA Structure — price position vs EMA stack (±2) ────────────
    const { fast: emaFast, medium: emaMedium, slow: emaSlow } = indicators.ema;
    const spot = indicators.currentClose;
    if (emaFast && emaMedium && emaSlow) {
      if (spot > emaFast && emaFast > emaMedium && emaMedium > emaSlow) {
        // Price riding above all EMAs in bullish stack
        signals.push({ name: 'EMA', value: `P>${emaFast.toFixed(0)}>${emaMedium.toFixed(0)}>${emaSlow.toFixed(0)}`, direction: 'BULLISH', score: 2, reason: 'Price above full bullish EMA stack' });
        totalScore += 2;
      } else if (spot < emaFast && emaFast < emaMedium && emaMedium < emaSlow) {
        // Price riding below all EMAs in bearish stack
        signals.push({ name: 'EMA', value: `P<${emaFast.toFixed(0)}<${emaMedium.toFixed(0)}<${emaSlow.toFixed(0)}`, direction: 'BEARISH', score: -2, reason: 'Price below full bearish EMA stack' });
        totalScore -= 2;
      } else if (spot > emaMedium && emaMedium > emaSlow) {
        // Partial alignment — price and medium above slow
        signals.push({ name: 'EMA', value: `P>${emaMedium.toFixed(0)}>${emaSlow.toFixed(0)}`, direction: 'BULLISH', score: 1, reason: 'Price above EMA21 > EMA50 — partial bull alignment' });
        totalScore += 1;
      } else if (spot < emaMedium && emaMedium < emaSlow) {
        signals.push({ name: 'EMA', value: `P<${emaMedium.toFixed(0)}<${emaSlow.toFixed(0)}`, direction: 'BEARISH', score: -1, reason: 'Price below EMA21 < EMA50 — partial bear alignment' });
        totalScore -= 1;
      } else {
        signals.push({ name: 'EMA', value: 'mixed', direction: 'NEUTRAL', score: 0, reason: 'EMAs mixed — no clear structure' });
      }
    }

    // ─── 3. VWAP (Primary — ±2) ─────────────────────────────────────────
    const vwap = indicators.vwap;
    if (vwap) {
      const pct = vwap.pctFromVWAP;
      let vwapScore = 0, vwapDir = 'NEUTRAL';
      let vwapReason = `Price at VWAP (${vwap.vwap})`;

      if (spot > vwap.upper1) {
        vwapScore = 2; vwapDir = 'BULLISH';
        vwapReason = `Price ${pct.toFixed(2)}% above VWAP+σ (${vwap.upper1}) — strong institutional demand`;
      } else if (spot > vwap.vwap) {
        vwapScore = 1; vwapDir = 'BULLISH';
        vwapReason = `Price ${pct.toFixed(2)}% above VWAP (${vwap.vwap})`;
      } else if (spot < vwap.lower1) {
        vwapScore = -2; vwapDir = 'BEARISH';
        vwapReason = `Price ${Math.abs(pct).toFixed(2)}% below VWAP-σ (${vwap.lower1}) — strong institutional selling`;
      } else if (spot < vwap.vwap) {
        vwapScore = -1; vwapDir = 'BEARISH';
        vwapReason = `Price ${Math.abs(pct).toFixed(2)}% below VWAP (${vwap.vwap})`;
      }

      signals.push({
        name:      'VWAP',
        value:     `${vwap.vwap} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`,
        direction: vwapDir,
        score:     vwapScore,
        reason:    vwapReason
      });
      totalScore += vwapScore;
    }

    // ─── 4. RSI — Momentum Mode (NOT reversal) ───────────────────────────
    // RSI > 55 means bullish momentum is strong. RSI < 45 = bearish momentum.
    // We do NOT buy calls on oversold (that's catching a falling knife).
    const rsi = indicators.rsi;
    if (rsi !== null) {
      if (rsi > 65) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BULLISH', score: 2, reason: `RSI ${rsi.toFixed(1)} — strong bullish momentum` });
        totalScore += 2;
      } else if (rsi >= 55) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BULLISH', score: 1, reason: `RSI ${rsi.toFixed(1)} — moderate bullish momentum` });
        totalScore += 1;
      } else if (rsi < 35) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BEARISH', score: -2, reason: `RSI ${rsi.toFixed(1)} — strong bearish momentum` });
        totalScore -= 2;
      } else if (rsi <= 45) {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'BEARISH', score: -1, reason: `RSI ${rsi.toFixed(1)} — moderate bearish momentum` });
        totalScore -= 1;
      } else {
        signals.push({ name: 'RSI', value: rsi.toFixed(1), direction: 'NEUTRAL', score: 0, reason: `RSI ${rsi.toFixed(1)} — neutral zone (45–55)` });
      }
    }

    // ─── 5. MACD — Crossover + Zone (noise-filtered) ────────────────────
    // Only score on actual crossovers (high conviction) or clear zone position.
    // Histogram divergence alone is too noisy on daily/75min candles.
    const macd = indicators.macd;
    if (macd) {
      if (macd.crossover) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BULLISH', score: 2, reason: 'MACD bullish crossover — momentum turning up' });
        totalScore += 2;
      } else if (macd.crossunder) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BEARISH', score: -2, reason: 'MACD bearish crossunder — momentum turning down' });
        totalScore -= 2;
      } else if (macd.macd > 0 && macd.macd > macd.signal) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BULLISH', score: 1, reason: 'MACD above zero & signal — bullish zone' });
        totalScore += 1;
      } else if (macd.macd < 0 && macd.macd < macd.signal) {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'BEARISH', score: -1, reason: 'MACD below zero & signal — bearish zone' });
        totalScore -= 1;
      } else {
        signals.push({ name: 'MACD', value: `H:${macd.histogram.toFixed(1)}`, direction: 'NEUTRAL', score: 0, reason: 'MACD neutral — no clear zone' });
      }
    }

    // ─── 6. Candle Pattern — Price Action ───────────────────────────────
    const cp = indicators.candlePattern;
    if (cp && cp.pattern !== 'NONE') {
      signals.push({
        name:      'Pattern',
        value:     cp.pattern.replace(/_/g, ' '),
        direction: cp.direction,
        score:     cp.score,
        reason:    `${cp.pattern.replace(/_/g, ' ')} — price action ${cp.direction.toLowerCase()}`
      });
      totalScore += cp.score;
    }

    // ─── 7. FII Bias — Smart Money Institutional Flow (±2) ──────────────
    const fiiBias = context.fiiBias;
    if (fiiBias) {
      const s = fiiBias.sentiment;
      let fiiScore = 0, fiiDir = 'NEUTRAL';
      if      (s === 'Strongly Bullish') { fiiScore =  2; fiiDir = 'BULLISH'; }
      else if (s === 'Bullish')          { fiiScore =  1; fiiDir = 'BULLISH'; }
      else if (s === 'Bearish')          { fiiScore = -1; fiiDir = 'BEARISH'; }
      else if (s === 'Strongly Bearish') { fiiScore = -2; fiiDir = 'BEARISH'; }

      if (fiiScore !== 0) {
        signals.push({
          name:      'FII',
          value:     `${s} (${(fiiBias.ratio * 100).toFixed(0)}% L)`,
          direction: fiiDir,
          score:     fiiScore,
          reason:    `FII ${s} — institutional bias is ${fiiDir.toLowerCase()}`
        });
        totalScore += fiiScore;
      }
    }

    // ─── 8. PCR — Options Sentiment Proxy (±1) ──────────────────────────
    // High PCR (>1.2): retail fear / hedging → contrarian bullish (smart money accumulates)
    // Low PCR (<0.8):  retail euphoria / call buying → contrarian bearish
    const pcr = context.pcr;
    if (pcr !== undefined && pcr !== null) {
      const pcrNum = Number(pcr);
      if (pcrNum > 1.2) {
        signals.push({ name: 'PCR', value: pcrNum.toFixed(2), direction: 'BULLISH', score: 1, reason: `PCR ${pcrNum.toFixed(2)} — retail hedging, smart money likely long` });
        totalScore += 1;
      } else if (pcrNum < 0.8) {
        signals.push({ name: 'PCR', value: pcrNum.toFixed(2), direction: 'BEARISH', score: -1, reason: `PCR ${pcrNum.toFixed(2)} — retail call euphoria, smart money likely short` });
        totalScore -= 1;
      } else {
        signals.push({ name: 'PCR', value: pcrNum.toFixed(2), direction: 'NEUTRAL', score: 0, reason: `PCR ${pcrNum.toFixed(2)} — neutral range` });
      }
    }

    // ─── 9. Volume Confirmation (±1) ────────────────────────────────────
    if (indicators.volumeRatio > cfg.entryRules.minVolumeMultiple) {
      const volScore = totalScore > 0 ? 1 : totalScore < 0 ? -1 : 0;
      if (volScore !== 0) {
        signals.push({
          name:      'Volume',
          value:     `${indicators.volumeRatio.toFixed(1)}x`,
          direction: volScore > 0 ? 'BULLISH' : 'BEARISH',
          score:     volScore,
          reason:    `Volume ${indicators.volumeRatio.toFixed(1)}x avg — confirms the move`
        });
        totalScore += volScore;
      }
    }

    // ─── Compile Result ──────────────────────────────────────────────────
    const absScore   = Math.abs(totalScore);
    const threshold  = context.threshold || cfg.entryRules.minSignalScore;
    const direction  = totalScore >=  threshold ? 'BUY_CALL'
                     : totalScore <= -threshold ? 'BUY_PUT'
                     : 'NEUTRAL';

    const bullishCount   = signals.filter(s => s.direction === 'BULLISH').length;
    const bearishCount   = signals.filter(s => s.direction === 'BEARISH').length;
    const confirmations  = direction === 'BUY_CALL' ? bullishCount
                         : direction === 'BUY_PUT'  ? bearishCount : 0;

    // Time filters — skipped in backtest mode (engine handles per-bar time checks)
    let timeFilter = null;
    if (!context.backtestMode) {
      if (cfg.entryRules.avoidFirstHour && isFirstHour()) {
        timeFilter = 'Avoiding first hour of trading';
      }
      if (cfg.entryRules.avoidLastHour && isLastHour()) {
        timeFilter = 'Avoiding last hour of trading';
      }
    }

    const MAX_SCORE = 17; // theoretical max: Supertrend±3 + EMA±2 + VWAP±2 + RSI±2 + MACD±2 + Pattern±2 + FII±2 + PCR±1 + Vol±1
    const confidence = Math.min(100, (absScore / MAX_SCORE) * 100);

    return {
      direction,
      score: totalScore,
      absScore,
      confidence:    confidence.toFixed(0),
      confirmations,
      signals,
      indicators: {
        rsi:         indicators.rsi?.toFixed(1),
        macd:        indicators.macd?.histogram?.toFixed(2),
        supertrend:  indicators.supertrend?.trend,
        stFlipped:   indicators.supertrend?.flipped,
        vwap:        indicators.vwap?.vwap,
        vwapPct:     indicators.vwap?.pctFromVWAP?.toFixed(3),
        atr:         indicators.atr?.toFixed(1),
        pattern:     indicators.candlePattern?.pattern,
        volumeRatio: indicators.volumeRatio?.toFixed(1)
      },
      vix,
      timeFilter,
      timestamp: indicators.timestamp,
      spot:      indicators.currentClose
    };
  }
}

export default SignalGenerator;
