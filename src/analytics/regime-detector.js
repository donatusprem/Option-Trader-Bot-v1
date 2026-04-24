/**
 * Regime Detector — classifies the current market into actionable regimes.
 * The bot adapts its strategy rules based on the detected regime.
 *
 * Regimes:
 *   TRENDING_UP    — strong uptrend, momentum strategies favored
 *   TRENDING_DOWN  — strong downtrend, momentum strategies favored
 *   RANGEBOUND     — sideways, mean-reversion strategies favored
 *   HIGH_VOLATILE  — VIX spike, reduce position sizes, widen stops
 *   BREAKOUT       — transitioning out of range, aggressive entries
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';
import { FIISentimentTracker } from './fii-scraper.js';

const log = createLogger('RegimeDetector');

export class RegimeDetector {
  constructor() {
    this.currentRegime = 'UNKNOWN';
    this.regimeHistory = [];
    this.fiiTracker = new FIISentimentTracker();
    this.regimeAdaptations = {
      TRENDING_UP: {
        signalThreshold: 3,       // Extremely aggressive in trends
        stopLossPct: 35,
        targetProfitPct: 80,
        preferredOption: 'CE',
        kellyMultiplier: 0.6,
        maxTradesPerDay: 3,       // Trending ride
        maxConcurrentPositions: 2 // Allow stacking
      },
      TRENDING_DOWN: {
        signalThreshold: 3,
        stopLossPct: 35,
        targetProfitPct: 80,
        preferredOption: 'PE',
        kellyMultiplier: 0.6,
        maxTradesPerDay: 3,       // Trending ride
        maxConcurrentPositions: 2 // Allow stacking
      },
      RANGEBOUND: {
        signalThreshold: 9,       // v2.3 Ultra-Sniper (Only A+ setups)
        stopLossPct: 15,          // Tight stops for rangebound scalps
        targetProfitPct: 30,      // Quick targets
        preferredOption: null,
        kellyMultiplier: 0.1,      // v2.3 Minimum exposure in chop
        maxTradesPerDay: 1,       // One shot in chop
        maxConcurrentPositions: 1
      },
      HIGH_VOLATILE: {
        signalThreshold: 5,       // Conviction needed but still active
        stopLossPct: 50,
        targetProfitPct: 100,
        preferredOption: null,
        kellyMultiplier: 0.3,
        maxTradesPerDay: 1,       // High risk, low frequency
        maxConcurrentPositions: 1
      },
      BREAKOUT: {
        signalThreshold: 4,
        stopLossPct: 40,
        targetProfitPct: 100,
        preferredOption: null,
        kellyMultiplier: 0.5,
        maxTradesPerDay: 2,       // Follow the break
        maxConcurrentPositions: 1 // Wait for trend confirmation to stack
      }
    };
  }

  /**
   * Detect the current market regime from candles and VIX.
   * @param {Array} candles - OHLCV candles (50+ bars)
   * @param {number} vix - Current India VIX
   * @param {number} pcr - Current Intraday Put-Call Ratio
   * @returns {object} { regime, confidence, adaptations, analysis }
   */
  detect(candles, vix, pcr = 1.0) {
    if (!candles || candles.length < 50) {
      return { regime: 'UNKNOWN', confidence: 0, adaptations: this.regimeAdaptations.RANGEBOUND };
    }

    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);

    // 1. Trend strength via proper ADX calculation
    const adxValue = TechnicalIndicators.ADX(highs, lows, closes, 14);
    const trendStrength = adxValue || 0;

    // 2. Volatility regime from ATR ratio
    const atrShort = TechnicalIndicators.ATR(highs, lows, closes, 5);
    const atrLong = TechnicalIndicators.ATR(highs, lows, closes, 20);
    const atrRatio = atrShort / atrLong;

    // 3. Range detection — price within Bollinger Bands
    const bb = TechnicalIndicators.BollingerBands(closes, 20, 2);
    const bbWidth = bb ? bb.width : 0;

    // 4. EMA alignment for trend direction
    const ema20 = TechnicalIndicators.EMA(closes, 20);
    const ema50 = TechnicalIndicators.EMA(closes, 50);
    const emaSlope = (ema20 - ema50) / ema50 * 100;

    // 5. VIX regime
    const vixHigh = vix > 22;
    const vixExtreme = vix > 30;

    // ─── Classification Logic ──────────────────────────────────────────
    let regime, confidence;
    const analysis = { trendStrength, atrRatio, bbWidth, emaSlope, vix };

    if (vixExtreme) {
      regime = 'HIGH_VOLATILE';
      confidence = 90;
    } else if (vixHigh && atrRatio > 1.5) {
      regime = 'HIGH_VOLATILE';
      confidence = 75;
    } else if (trendStrength > 25 && emaSlope > 0.3) {
      regime = 'TRENDING_UP';
      confidence = Math.min(90, 50 + trendStrength);
    } else if (trendStrength > 25 && emaSlope < -0.3) {
      regime = 'TRENDING_DOWN';
      confidence = Math.min(90, 50 + trendStrength);
    } else if (atrRatio > 1.3 && bbWidth < 3) {
      // Volatility expanding from a narrow range → breakout
      regime = 'BREAKOUT';
      confidence = 65;
    } else if (bbWidth < 4 && trendStrength < 20) {
      regime = 'RANGEBOUND';
      confidence = Math.min(85, 60 + (20 - trendStrength));
    } else {
      // Mixed — default to rangebound with low confidence
      regime = 'RANGEBOUND';
      confidence = 40;
    }

    // ─── 6. Volume Force Protection ──────────────────────────────────
    const volumes = candles.map(c => c.volume || 0);
    const volShort = TechnicalIndicators.SMA(volumes, 5) || 0;
    const volLong = TechnicalIndicators.SMA(volumes, 20) || 1;
    const volumeRatio = volShort / volLong;

    // ─── 7. FII & PCR Weightage Cues (Reference, not Veto) ────────────────
    const fiiBias = this.fiiTracker.getBias();
    let cueWeight = 0;

    // FII Cue
    if (fiiBias.sentiment.includes('Bullish')) cueWeight += 1;
    else if (fiiBias.sentiment.includes('Bearish')) cueWeight -= 1;

    // PCR Cue
    if (pcr > 1.15) cueWeight += 1;
    else if (pcr < 0.85) cueWeight -= 1;

    // Volume Multiplier (Priority)
    let synergyMultiplier = 1.0;
    if (volumeRatio > 1.2) {
        log.info(`🔥 High Volume Surge Detected (Ratio: ${volumeRatio.toFixed(2)}). Increasing Confidence.`);
        synergyMultiplier = 1.3;
        confidence = Math.min(98, confidence + 10);
    }

    // Cue Alignment Bonus
    if (regime === 'TRENDING_UP' && cueWeight >= 1) {
        synergyMultiplier *= 1.2; 
    } else if (regime === 'TRENDING_DOWN' && cueWeight <= -1) {
        synergyMultiplier *= 1.2;
    }
    
    // Macro Divergence (Penalty, not Veto)
    if (cueWeight === 0 && Math.abs(emaSlope) > 0.5) {
       log.warn('⚠️ MACRO DIVERGENCE: Market moving despite split sentiment. Following Price Action (Penalty: 0.9x)');
       synergyMultiplier *= 0.9;
    }

    // Clone adaptations so we don't mutate the base map
    const finalAdaptations = { ...this.regimeAdaptations[regime] };
    finalAdaptations.kellyMultiplier = (finalAdaptations.kellyMultiplier || 0.5) * synergyMultiplier;
    finalAdaptations.volumeRatio = volumeRatio; // Pass to signal generator

    // Track regime changes
    if (regime !== this.currentRegime) {
      log.info(`Regime change: ${this.currentRegime} → ${regime} (confidence: ${confidence}%)`);
      this.regimeHistory.push({
        from: this.currentRegime,
        to: regime,
        confidence,
        timestamp: new Date().toISOString(),
        analysis
      });
      this.currentRegime = regime;
    }

    return {
      regime,
      confidence,
      adaptations: finalAdaptations,
      fiiBias,
      pcr,
      smc: TechnicalIndicators.detectSMC(candles),
      mtf: TechnicalIndicators.analyzeMTF(candles),
      analysis,
      history: this.regimeHistory.slice(-10)
    };
  }

  /**
   * Simplified trend strength (ADX-like) using directional movement.
   * Returns 0-50 scale; >25 = trending, <20 = ranging.
   */
  _calcTrendStrength(closes, period = 14) {
    if (closes.length < period * 2) return 0;

    const recent = closes.slice(-period);
    const prior = closes.slice(-period * 2, -period);

    // Simple approach: absolute price change relative to average range
    const recentChange = Math.abs(recent[recent.length - 1] - recent[0]);
    const priorChange = Math.abs(prior[prior.length - 1] - prior[0]);

    const avgPrice = (recent[recent.length - 1] + recent[0]) / 2;
    const changePct = (recentChange / avgPrice) * 100;

    // Consistency: count bars moving in same direction
    let upBars = 0, downBars = 0;
    for (let i = 1; i < recent.length; i++) {
      if (recent[i] > recent[i - 1]) upBars++;
      else downBars++;
    }
    const consistency = Math.abs(upBars - downBars) / period;

    return Math.min(50, changePct * 10 * (0.5 + consistency));
  }

  /** Get current regime adaptations for the strategy engine */
  getAdaptations() {
    return this.regimeAdaptations[this.currentRegime] || this.regimeAdaptations.RANGEBOUND;
  }

  /** Get regime summary for dashboard */
  getSummary() {
    return {
      current: this.currentRegime,
      adaptations: this.getAdaptations(),
      changes: this.regimeHistory.length,
      history: this.regimeHistory.slice(-5)
    };
  }
}

export default RegimeDetector;
