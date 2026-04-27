/**
 * Signal Generator v2.4 — "Surgical Scalper"
 *
 * Clean architecture: STRUCTURE → TRIGGER → CONFIRM → MACRO FILTER
 *
 *   STRUCTURE (Must align)
 *   ── Supertrend                  ±3  trend direction anchor
 *   ── VWAP position               ±2  institutional value anchor
 *
 *   TRIGGER (Momentum confirmation)
 *   ── EMA 9/21 alignment          ±3  trend alignment + crossover
 *   ── RSI momentum                ±2  trend strength (NOT reversal)
 *
 *   CONFIRMATION
 *   ── Volume Surge                ±2  participation validation
 *   ── OI Buildup                  ±2  smart money positioning
 *
 *   MACRO FILTER (Can veto)
 *   ── FII Bias                    ±2  institutional flow direction
 *   ── PCR                         ±2  options market sentiment
 *
 *   Max theoretical score: ±18
 *   Default trigger threshold: |score| ≥ 6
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
   * @param {object} context - { pcr, fiiBias, regime, threshold, candles75, ... }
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

    // ═══════════════════════════════════════════════════════════════════
    // STEP 1: STRUCTURE — Primary trend anchors (must align for a trade)
    // ═══════════════════════════════════════════════════════════════════

    // ─── 1a. Supertrend (±3) ─────────────────────────────────────────
    const st = indicators.supertrend;
    if (st) {
      const score = st.trend === 'UP' ? 3 : -3;
      signals.push({
        name: 'Supertrend',
        value: st.trend,
        direction: st.trend === 'UP' ? 'BULLISH' : 'BEARISH',
        score: 3,
        reason: `Supertrend ${st.trend}${st.flipped ? ' (JUST FLIPPED!)' : ''}`
      });
      totalScore += score;
    }

    // ─── 1b. VWAP Position (±2) ──────────────────────────────────────
    const vwap = indicators.vwap;
    if (vwap && vwap.vwap) {
      const vwapScore = spot > vwap.vwap ? 2 : -2;
      signals.push({
        name: 'VWAP',
        value: spot > vwap.vwap ? 'Above' : 'Below',
        direction: spot > vwap.vwap ? 'BULLISH' : 'BEARISH',
        score: 2,
        reason: `Price ${spot > vwap.vwap ? 'above' : 'below'} VWAP (${vwap.vwap.toFixed(0)})`
      });
      totalScore += vwapScore;
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 2: TRIGGER — Momentum confirmation
    // ═══════════════════════════════════════════════════════════════════

    // ─── 2a. EMA Structure (±3) ──────────────────────────────────────
    const { fast: emaFast, medium: emaMedium, slow: emaSlow } = indicators.ema || {};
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

    // ─── 2b. RSI Momentum (±2) ───────────────────────────────────────
    // Simple momentum confirmation — NOT reversal/mean-reversion
    const rsi = indicators.rsi;
    if (rsi !== null && rsi !== undefined) {
      let rsiScore = 0;
      if (rsi > 55 && rsi < 75) { rsiScore = 2; }       // Bullish momentum (not overbought)
      else if (rsi < 45 && rsi > 25) { rsiScore = -2; }  // Bearish momentum (not oversold)
      // Extreme RSI = exhaustion, don't add points
      else if (rsi >= 75) { rsiScore = -1; }  // Overbought exhaustion warning
      else if (rsi <= 25) { rsiScore = 1; }   // Oversold exhaustion warning

      if (rsiScore !== 0) {
        signals.push({
          name: 'RSI',
          value: rsi.toFixed(1),
          direction: rsiScore > 0 ? 'BULLISH' : 'BEARISH',
          score: Math.abs(rsiScore),
          reason: rsi >= 75 ? 'Overbought Exhaustion' : rsi <= 25 ? 'Oversold Exhaustion' : `Momentum RSI ${rsi.toFixed(0)}`
        });
        totalScore += rsiScore;
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 3: CONFIRMATION — Volume + Smart Money
    // ═══════════════════════════════════════════════════════════════════

    // ─── 3a. Volume Surge (±2 if > 1.5x) ────────────────────────────
    const volRatio = indicators.volumeRatio || 1.0;
    if (volRatio >= 1.5) {
      const volScore = totalScore > 0 ? 2 : (totalScore < 0 ? -2 : 0);
      if (volScore !== 0) {
        signals.push({ name: 'Volume', value: `${volRatio.toFixed(1)}x`, direction: volScore > 0 ? 'BULLISH' : 'BEARISH', score: 2, reason: `Volume Surge (${volRatio.toFixed(1)}x avg)` });
        totalScore += volScore;
      }
    }

    // ─── 3b. OI Buildup / Smart Money (±2) ──────────────────────────
    const buildup = context.atmBuildup;
    if (buildup) {
      let oiScore = 0;
      // CE Short Build = Writers selling CE = Resistance = Bearish signal
      if (buildup.CE?.buildup === 'Short Build') oiScore -= 2;
      else if (buildup.CE?.buildup === 'Long Unwinding') oiScore -= 1;
      else if (buildup.CE?.buildup === 'Short Covering') oiScore += 1;

      // PE Short Build = Writers selling PE = Support = Bullish signal
      if (buildup.PE?.buildup === 'Short Build') oiScore += 2;
      else if (buildup.PE?.buildup === 'Long Unwinding') oiScore += 1;
      else if (buildup.PE?.buildup === 'Short Covering') oiScore -= 1;

      if (oiScore !== 0) {
        signals.push({
          name: 'OI Buildup',
          value: `CE:${buildup.CE?.buildup || 'N/A'} PE:${buildup.PE?.buildup || 'N/A'}`,
          direction: oiScore > 0 ? 'BULLISH' : 'BEARISH',
          score: Math.abs(oiScore),
          reason: 'Smart Money Positioning'
        });
        totalScore += oiScore;
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 4: Institutional SMC (Smart Money Concepts) — (±8)
    // ═══════════════════════════════════════════════════════════════════
    
    const smc = indicators.smc;
    if (smc) {
      // 4a. Market Structure Alignment (±4)
      if (smc.structureAlignment !== 'MIXED') {
        const score = smc.structureAlignment === 'BULLISH' ? 4 : -4;
        signals.push({ 
          name: 'Structure', 
          value: smc.structureAlignment, 
          direction: score > 0 ? 'BULLISH' : 'BEARISH', 
          score: 4, 
          reason: `MTF Structure Alignment: ${smc.structureAlignment}` 
        });
        totalScore += score;
      }

      // 4b. Value Zones (OB / FVG) (±3)
      const inDemand = smc.ob?.type === 'DEMAND' && spot <= smc.ob.high * 1.002 && spot >= smc.ob.low * 0.998;
      const inSupply = smc.ob?.type === 'SUPPLY' && spot >= smc.ob.low * 0.998 && spot <= smc.ob.high * 1.002;
      
      if (inDemand) {
        signals.push({ name: 'Order Block', value: 'DEMAND', direction: 'BULLISH', score: 3, reason: 'Price in Institutional Demand Zone' });
        totalScore += 3;
      } else if (inSupply) {
        signals.push({ name: 'Order Block', value: 'SUPPLY', direction: 'BEARISH', score: 3, reason: 'Price in Institutional Supply Zone' });
        totalScore -= 3;
      }

      // 4c. Change of Character (CHoCH) (±2)
      if (smc.choch) {
        const score = smc.msb === 'BULLISH' ? 2 : -2;
        signals.push({ name: 'CHoCH', value: 'Detected', direction: score > 0 ? 'BULLISH' : 'BEARISH', score: 2, reason: 'Change of Character (Trend Shift)' });
        totalScore += score;
      }
    }

    // ─── 4d. MTF Candle Confirmation (±2) ───────────────────────────
    const mtf = indicators.mtf;
    if (mtf && mtf.alignment !== 'MIXED') {
      const score = mtf.alignment === 'BULLISH' ? 2 : -2;
      signals.push({ name: 'MTF Alignment', value: mtf.alignment, direction: score > 0 ? 'BULLISH' : 'BEARISH', score: 2, reason: `Candle Alignment (1m+15m+75m): ${mtf.alignment}` });
      totalScore += score;
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 5: MACRO FILTER — Institutional sentiment (±4)
    // ═══════════════════════════════════════════════════════════════════

    // ─── 4a. PCR (±2) ───────────────────────────────────────────────
    const pcrVal = context.pcr;
    if (pcrVal !== undefined && pcrVal !== null) {
      let pcrScore = 0;
      if (pcrVal > 1.2) pcrScore = 2;       // High PCR = More PE writing = Bullish
      else if (pcrVal < 0.8) pcrScore = -2;  // Low PCR = More CE writing = Bearish

      if (pcrScore !== 0) {
        signals.push({
          name: 'PCR',
          value: pcrVal.toFixed(2),
          direction: pcrScore > 0 ? 'BULLISH' : 'BEARISH',
          score: 2,
          reason: `PCR ${pcrVal.toFixed(2)} — ${pcrScore > 0 ? 'Bullish' : 'Bearish'} Sentiment`
        });
        totalScore += pcrScore;
      }
    }

    // ─── 4b. FII Bias (±2) ──────────────────────────────────────────
    const fiiBias = context.fiiBias;
    if (fiiBias && fiiBias.sentiment) {
      let fiiScore = 0;
      const isBullishFii = fiiBias.sentiment.includes('Bullish');
      const isBearishFii = fiiBias.sentiment.includes('Bearish');

      if (isBullishFii) fiiScore = 2;
      else if (isBearishFii) fiiScore = -2;

      if (fiiScore !== 0) {
        signals.push({
          name: 'FII Bias',
          value: fiiBias.sentiment,
          direction: fiiScore > 0 ? 'BULLISH' : 'BEARISH',
          score: 2,
          reason: `Macro: FII ${fiiBias.sentiment}`
        });
        totalScore += fiiScore;
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 5: DECISION — Score threshold + Hard Veto Filters
    // ═══════════════════════════════════════════════════════════════════

    // v3.1 Vulture Hardening: High conviction required for small accounts (₹12k)
    let threshold = context.threshold || 10; 
    
    // VIX adaptation: only bump threshold in extreme volatility
    if (vix && vix > 25) threshold += 2;

    const absScore = Math.abs(totalScore);
    let direction = totalScore >= threshold ? 'BUY_CALL'
                    : totalScore <= -threshold ? 'BUY_PUT'
                    : 'NEUTRAL';

    let filterReason = null;
    let suggestedLimitPriceSpot = null;
    let entryType = 'MARKET';

    // v2.6 Limit Order Logic: If we have an Order Block, use it as a Limit Entry
    if (direction !== 'NEUTRAL' && smc && smc.ob) {
      entryType = 'LIMIT';
      // Entry at 50% of the Order Block (Mean Threshold)
      suggestedLimitPriceSpot = (smc.ob.high + smc.ob.low) / 2;
    }

    // ─── VETO 1: VWAP Overextension ─────────────────────────────────
    if (direction !== 'NEUTRAL' && vwap && vwap.vwap) {
      const vwapDist = Math.abs((spot - vwap.vwap) / vwap.vwap) * 100;
      const vwapLimit = context.maxVwapDist || 0.4;
      if (vwapDist > vwapLimit) {
        filterReason = `VETO: Price ${vwapDist.toFixed(2)}% from VWAP (limit ${vwapLimit}%)`;
        direction = 'NEUTRAL';
      }
    }

    // ─── VETO 2: ADX Trend Strength ─────────────────────────────────
    if (direction !== 'NEUTRAL' && indicators.adx !== null) {
      const adxThreshold = context.adxThreshold || 18;
      if (indicators.adx < adxThreshold && absScore < 10) {
        filterReason = `VETO: ADX ${indicators.adx.toFixed(1)} < ${adxThreshold} (Choppy)`;
        direction = 'NEUTRAL';
      }
    }

    // ─── VETO 3: Macro Divergence (FII opposes signal in range) ─────
    if (direction !== 'NEUTRAL' && fiiBias?.sentiment) {
      const isRange = context.regime === 'RANGEBOUND' || context.regime === 'UNKNOWN';
      const isBearishFii = fiiBias.sentiment.includes('Bearish');
      const isBullishFii = fiiBias.sentiment.includes('Bullish');

      if (isRange) {
        if (direction === 'BUY_CALL' && isBearishFii) {
          filterReason = 'VETO: Buying calls against Bearish FII in range';
          direction = 'NEUTRAL';
        }
        if (direction === 'BUY_PUT' && isBullishFii) {
          filterReason = 'VETO: Buying puts against Bullish FII in range';
          direction = 'NEUTRAL';
        }
      }
    }

    // ─── VETO 4: 15m HTF Structure Alignment ────────────────────────
    // Surgical Scalper must ONLY trade in the direction of the 15m structure
    if (direction !== 'NEUTRAL' && smc) {
      if (direction === 'BUY_CALL' && smc.tf15m?.msb !== 'BULLISH') {
        filterReason = 'VETO: Signal opposes 15m HTF Structure Break';
        direction = 'NEUTRAL';
      }
      if (direction === 'BUY_PUT' && smc.tf15m?.msb !== 'BEARISH') {
        filterReason = 'VETO: Signal opposes 15m HTF Structure Break';
        direction = 'NEUTRAL';
      }
    }

    // ═══════════════════════════════════════════════════════════════════
    // STEP 6: COMPILE RESULT
    // ═══════════════════════════════════════════════════════════════════

    const bullishCount = signals.filter(s => s.direction === 'BULLISH').length;
    const bearishCount = signals.filter(s => s.direction === 'BEARISH').length;
    const confirmations = direction === 'BUY_CALL' ? bullishCount
                        : direction === 'BUY_PUT' ? bearishCount : 0;

    const MAX_SCORE = 26; // v2.5: 3(ST)+2(VWAP)+3(EMA)+2(RSI)+2(VOL)+2(OI)+2(PCR)+2(FII)+4(BOS)+2(CHoCH)+2(MTF)
    const confidence = Math.min(100, (absScore / MAX_SCORE) * 100);

    const signalDetails = signals.map(s => `${s.name}(${s.score})`).join(', ');
    const reason = filterReason || (direction === 'NEUTRAL' ? `Score ${absScore} < ${threshold} [${signalDetails}]` : `Strategy Approved [${signalDetails}]`);

    return {
      direction,
      entryType,
      limitPriceSpot: suggestedLimitPriceSpot,
      score: totalScore,
      absScore,
      threshold,
      confirmations,
      confidence: confidence.toFixed(0),
      signals,
      reason,
      indicators: {
        rsi: indicators.rsi?.toFixed(1),
        supertrend: indicators.supertrend?.trend,
        vwap: vwap?.vwap,
        adx: indicators.adx?.toFixed(1),
        volumeRatio: volRatio.toFixed(1),
        ema9: emaFast?.toFixed(1),
        ema21: emaMedium?.toFixed(1),
      },
      vix,
      regime: context.regime || 'UNKNOWN',
      timestamp: indicators.timestamp
    };
  }
}

export default SignalGenerator;
