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
        signalThreshold: 5,       // lower bar — go with the trend
        stopLossPct: 35,          // tighter stops in trends
        targetProfitPct: 80,      // let winners run
        preferredOption: 'CE',
        kellyMultiplier: 0.6      // slightly more aggressive
      },
      TRENDING_DOWN: {
        signalThreshold: 5,
        stopLossPct: 35,
        targetProfitPct: 80,
        preferredOption: 'PE',
        kellyMultiplier: 0.6
      },
      RANGEBOUND: {
        signalThreshold: 8,       // higher bar — need strong conviction
        stopLossPct: 30,          // tight stops, mean reversion
        targetProfitPct: 50,      // take profits quickly
        preferredOption: null,    // either direction
        kellyMultiplier: 0.4     // conservative
      },
      HIGH_VOLATILE: {
        signalThreshold: 9,       // very high bar
        stopLossPct: 50,          // wider stops to avoid whipsaw
        targetProfitPct: 100,     // bigger moves possible
        preferredOption: null,
        kellyMultiplier: 0.3     // very conservative sizing
      },
      BREAKOUT: {
        signalThreshold: 6,
        stopLossPct: 40,
        targetProfitPct: 100,
        preferredOption: null,
        kellyMultiplier: 0.5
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

    // 1. Trend strength via ADX-like calculation
    const trendStrength = this._calcTrendStrength(closes);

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

    // ─── 6. FII & PCR Synergy Overrides ──────────────────────────────
    const fiiBias = this.fiiTracker.getBias();
    let synergyMultiplier = 1.0;

    // Bearish Magnet Synergy
    if (fiiBias.sentiment.includes('Bearish') && pcr < 0.85) {
        log.info('🐻 FII & PCR Bearish Synergy Detected (Multiplier: 1.5x)');
        regime = 'TRENDING_DOWN'; // Force bias
        confidence = Math.min(95, confidence + 20);
        synergyMultiplier = 1.5;
    } 
    // Bullish Magnet Synergy
    else if (fiiBias.sentiment.includes('Bullish') && pcr > 1.15) {
        log.info('🐂 FII & PCR Bullish Synergy Detected (Multiplier: 1.5x)');
        regime = 'TRENDING_UP'; // Force bias
        confidence = Math.min(95, confidence + 20);
        synergyMultiplier = 1.5;
    }
    // Divergence Dampener
    else if ((fiiBias.sentiment.includes('Bearish') && pcr > 1.2) || 
             (fiiBias.sentiment.includes('Bullish') && pcr < 0.8)) {
        log.warn('⚠️ MACRO DIVERGENCE: FII opposes Intraday PCR. Halting momentum trades.');
        regime = 'RANGEBOUND';
        confidence = Math.min(confidence, 50);
        synergyMultiplier = 0.5;
    }

    // Clone adaptations so we don't mutate the base map
    const finalAdaptations = { ...this.regimeAdaptations[regime] };
    finalAdaptations.kellyMultiplier = (finalAdaptations.kellyMultiplier || 0.5) * synergyMultiplier;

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
      analysis,
      history: this.regimeHistory.slice(-10) // last 10 regime changes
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
