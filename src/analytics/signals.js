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

    // ─── 1. Supertrend (Primary — ±4, bonus +2 on fresh flip) ───────────
    const st = indicators.supertrend;
    if (st) {
      const base  = st.trend === 'UP' ? 4 : -4;
      const bonus = st.flipped ? (base > 0 ? 2 : -2) : 0; // fresh reversal = stronger
      const score = base + bonus;
      const label = st.flipped ? `${st.trend} ⚡FLIP` : st.trend;
      signals.push({
        name:      'Supertrend',
        value:     label,
        direction: st.trend === 'UP' ? 'BULLISH' : 'BEARISH',
        score:     Math.abs(score),
        reason:    st.flipped
          ? `Supertrend just flipped ${st.trend} — high-conviction trend pulse`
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

    // ─── 9. Volume Confirmation (±2 — HIGHER PRIORITY) ──────────────────
    if (indicators.volumeRatio > cfg.entryRules.minVolumeMultiple) {
      const volScore = totalScore > 0 ? 2 : totalScore < 0 ? -2 : 0;
      if (volScore !== 0) {
        signals.push({
          name:      'Volume',
          value:     `${indicators.volumeRatio.toFixed(1)}x`,
          direction: volScore > 0 ? 'BULLISH' : 'BEARISH',
          score:     Math.abs(volScore),
          reason:    `Volume ${indicators.volumeRatio.toFixed(1)}x avg — high-conviction confirmation surge`
        });
        totalScore += volScore;
      }
    }

    // ─── 10. OI Wall Awareness (Resistance/Support) ────────────────────
    const suppRes = context.suppRes;
    if (suppRes && suppRes.resistance && suppRes.support) {
      const distToRes = suppRes.resistance.strike - spot;
      const distToSupp = spot - suppRes.support.strike;

      // Penalize buying CALLs into a heavy resistance wall
      if (totalScore > 0 && distToRes > 0 && distToRes < 40) {
        signals.push({ name: 'OI Wall', value: `R:${suppRes.resistance.strike}`, direction: 'BEARISH', score: -2, reason: `Approaching major Call Writing wall at ${suppRes.resistance.strike} (Dist: ${distToRes.toFixed(0)})` });
        totalScore -= 2;
      }
      // Penalize buying PUTs into a heavy support floor
      if (totalScore < 0 && distToSupp > 0 && distToSupp < 40) {
        signals.push({ name: 'OI Wall', value: `S:${suppRes.support.strike}`, direction: 'BULLISH', score: 2, reason: `Approaching major Put Writing floor at ${suppRes.support.strike} (Dist: ${distToSupp.toFixed(0)})` });
        totalScore += 2;
      }
      
      // Bonus for actual breakout/breakdown
      if (totalScore > 3 && spot > (suppRes.resistance.strike + 10)) {
        signals.push({ name: 'Breakout', value: 'CE WALL', direction: 'BULLISH', score: 1, reason: `Confirmed breakout above ${suppRes.resistance.strike} resistance` });
        totalScore += 1;
      }
    }

    // ─── 11. Anti-Trap Layered Verification (Cross-Checks) ────────────────
    
    // Trap A: Low Volume Breakout (The "Manipulation" Trap)
    if (Math.abs(totalScore) > 3 && (indicators.volumeRatio || 0) < 0.8) {
        signals.push({ name: 'Trap Check', value: 'LOW_VOL', direction: 'NEUTRAL', score: -3, reason: `Momentum lacks volume support (${indicators.volumeRatio}) — Possible Fakeout` });
        totalScore += (totalScore > 0 ? -3 : 3);
    }

    // Trap B: RSI Divergence (The "Exhaustion" Trap)
    if (candles.length > 5) {
        const prevPrice = candles[candles.length - 6].close;
        const prevRsi   = indicators.rsi_prev || 50; // Assume we passed rsi_prev from computeAll
        
        const priceRising = spot > prevPrice;
        const rsiFalling  = (indicators.rsi || 0) < prevRsi;
        const rsiRising   = (indicators.rsi || 0) > prevRsi;
        const priceFalling = spot < prevPrice;

        if (totalScore > 3 && priceRising && rsiFalling) {
            signals.push({ name: 'Trap Check', value: 'DIV_BEAR', direction: 'BEARISH', score: -4, reason: 'Bearish RSI Divergence — Exhaustion detected' });
            totalScore -= 4;
        } else if (totalScore < -3 && priceFalling && rsiRising) {
            signals.push({ name: 'Trap Check', value: 'DIV_BULL', direction: 'BULLISH', score: 4, reason: 'Bullish RSI Divergence — Fake breakdown' });
            totalScore += 4;
        }
    }

    // ─── Compile Result ──────────────────────────────────────────────────
    let threshold  = context.threshold || cfg.entryRules.minSignalScore;
    
    // VIX Adaptation (Institutional Rule)
    if (vix) {
      if (vix < 14) {
        threshold += 1; // Slight tightening in complacent markets
      } else if (vix > 24) {
        threshold += 2; // High conviction needed for wild swings
      }
    }

    // ─── Trap C: Institution Neutralization (Veto Repair) ───────────
    // If volume is high (>1.3x), we ignore macro divergence penalties
    const volumeRatio = context.volumeRatio || (indicators.volumeRatio || 1.0);
    if (Math.abs(totalScore) > 3 && volumeRatio > 1.3) {
        signals.push({ name: 'Volume Force', value: 'INSTITUTIONAL', direction: 'NEUTRAL', score: 2, reason: `High Volume (${volumeRatio.toFixed(2)}x) overrides macro doubt — Follow the Big Money.` });
        totalScore += (totalScore > 0 ? 2 : -2);
    }

    const absScore = Math.abs(totalScore);
    let direction  = totalScore >=  threshold ? 'BUY_CALL'
                     : totalScore <= -threshold ? 'BUY_PUT'
                     : 'NEUTRAL';

    const bullishCount   = signals.filter(s => s.direction === 'BULLISH').length;
    const bearishCount   = signals.filter(s => s.direction === 'BEARISH').length;
    const confirmations  = direction === 'BUY_CALL' ? bullishCount
                         : direction === 'BUY_PUT'  ? bearishCount : 0;

    // ─── Institutional Filters ───────────────────────────────────────────
    let filterReason = null;

    // 1. 75-Minute Trend Filter
    if (direction !== 'NEUTRAL' && context.candles75?.length >= 50) {
      const ema75 = TechnicalIndicators.computeAll(context.candles75, params)?.ema;
      if (ema75 && ema75.fast && ema75.medium) {
        const trend75 = ema75.fast > ema75.medium ? 'BULLISH' : 'BEARISH';
        if ((direction === 'BUY_CALL' && trend75 !== 'BULLISH') || 
            (direction === 'BUY_PUT' && trend75 !== 'BEARISH')) {
          filterReason = `75m Trend mismatch (${trend75}) — Institutional Anchor Filter`;
          direction = 'NEUTRAL';
        }
      }
    }

    // 2. VWAP Proximity (Avoid Buying the Peak)
    if (direction !== 'NEUTRAL' && indicators.vwap) {
      const vwapDist = Math.abs(indicators.vwap.pctFromVWAP);
      const maxDist  = context.maxVwapDist || 0.6;
      if (vwapDist > maxDist) {
        filterReason = `Overextended from VWAP (${vwapDist.toFixed(2)}% > ${maxDist}%) — Reversion Risk`;
        direction = 'NEUTRAL';
      }
    }

    // 3. ADX Choppiness Filter
    if (direction !== 'NEUTRAL' && indicators.adx !== null) {
      const adxThreshold = 20; 
      const isVolumeForce = (context.volumeRatio || 1.0) >= 1.3;

      if (indicators.adx < adxThreshold && !isVolumeForce) {
        filterReason = `Market too choppy (ADX: ${indicators.adx.toFixed(1)} < ${adxThreshold}) and no Volume Force`;
        direction = 'NEUTRAL';
      }
    }

    // Time filters
    let timeFilter = filterReason;
    if (!context.backtestMode) {
      if (cfg.entryRules.avoidFirstHour && isFirstHour()) {
        timeFilter = 'Avoiding first hour of trading';
      }
      if (cfg.entryRules.avoidLastHour && isLastHour()) {
        timeFilter = 'Avoiding last hour of trading';
      }
    }

    const MAX_SCORE = 17;
    const confidence = Math.min(100, (absScore / MAX_SCORE) * 100);

    // ─── Pivot Points (SL Targets) ──────────────────────────────────
    const pivots = TechnicalIndicators.findPivots(candles);
    let slSuggest = null;
    if (direction === 'BUY_CALL' && pivots?.pivotLow) {
      slSuggest = pivots.pivotLow - (spot * 0.0005); // slight buffer below pivot
    } else if (direction === 'BUY_PUT' && pivots?.pivotHigh) {
      slSuggest = pivots.pivotHigh + (spot * 0.0005); // slight buffer above pivot
    }

    return {
      direction,
      score: totalScore,
      absScore,
      threshold,
      confidence:    confidence.toFixed(0),
      confirmations,
      signals,
      suggestedSLPrice: slSuggest,
      indicators: {
        rsi:         indicators.rsi?.toFixed(1),
        macd:        indicators.macd?.histogram?.toFixed(2),
        supertrend:  indicators.supertrend?.trend,
        stFlipped:   indicators.supertrend?.flipped,
        vwap:        indicators.vwap?.vwap,
        vwapPct:     indicators.vwap?.pctFromVWAP?.toFixed(3),
        atr:         indicators.atr?.toFixed(1),
        adx:         indicators.adx?.toFixed(1),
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
