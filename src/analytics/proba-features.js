/**
 * Probability Features Module
 * 
 * Feature engineering for probabilistic prediction models.
 * Creates features from OI changes, PCR, institutional flow data.
 * 
 * Features:
 * - COI (Change in Open Interest) + Price Action → Buildup classification
 * - PCR Bands → Categorical encoding
 * - Rolling statistics → Moving averages, volatility
 * - Lag features → Historical values
 * - Institutional flow → FII/DII/PRO/Client positioning
 */

import { createLogger } from '../utils/logger.js';
import path from 'path';
import fs from 'fs';

const log = createLogger('ProbaFeatures');

export const PCR_BANDS = {
  STRONGLY_BULLISH: { min: 1.3, label: 'STRONGLY_BULLISH' },
  BULLISH: { min: 1.15, max: 1.3, label: 'BULLISH' },
  NEUTRAL: { min: 0.85, max: 1.15, label: 'NEUTRAL' },
  BEARISH: { min: 0.7, max: 0.85, label: 'BEARISH' },
  STRONGLY_BEARISH: { min: 0, max: 0.7, label: 'STRONGLY_BEARISH' }
};

/**
 * Phase 3: shared helper. Bin composite score ∈ [-1, +1] into the same
 * labels the probability engine's fiiBias table uses. Exported so other
 * modules (setup-detector) can stay aligned with proba-features without
 * importing the class.
 */
export function compositeBand(score) {
  if (typeof score !== 'number' || Number.isNaN(score)) return 'Neutral';
  if (score >= 0.5) return 'Strongly Bullish';
  if (score >= 0.2) return 'Bullish';
  if (score <= -0.5) return 'Strongly Bearish';
  if (score <= -0.2) return 'Bearish';
  return 'Neutral';
}

export const BUILDUP_TYPES = {
  LONG_BUILDUP: 'LONG_BUILDUP',      // Price up + OI up (Strong bullish)
  SHORT_BUILDUP: 'SHORT_BUILDUP',    // Price down + OI up (Strong bearish)
  LONG_UNWINDING: 'LONG_UNWINDING', // Price down + OI down (Weak bearish)
  SHORT_COVERING: 'SHORT_COVERING',  // Price up + OI down (Weak bullish/trap)
  NEUTRAL: 'NEUTRAL'
};

export class ProbaFeatures {
  constructor() {
    this.featureCache = new Map();
    this.history = [];
    this.maxHistory = 100;
  }

  /**
   * Phase 2: bin a composite score ∈ [-1, +1] into the same labels the
   * probability engine's fiiBias table uses.
   */
  _compositeBand(score) {
    return compositeBand(score);
  }

  /**
   * Classify PCR into categorical bands
   */
  classifyPCR(pcr) {
    if (pcr >= 1.3) return PCR_BANDS.STRONGLY_BULLISH.label;
    if (pcr >= 1.15) return PCR_BANDS.BULLISH.label;
    if (pcr >= 0.85) return PCR_BANDS.NEUTRAL.label;
    if (pcr >= 0.7) return PCR_BANDS.BEARISH.label;
    return PCR_BANDS.STRONGLY_BEARISH.label;
  }

  /**
   * Classify OI buildup based on price and OI changes
   */
  classifyBuildup(priceChange, oiChange) {
    if (priceChange > 0 && oiChange > 0) return BUILDUP_TYPES.LONG_BUILDUP;
    if (priceChange < 0 && oiChange > 0) return BUILDUP_TYPES.SHORT_BUILDUP;
    if (priceChange < 0 && oiChange < 0) return BUILDUP_TYPES.LONG_UNWINDING;
    if (priceChange > 0 && oiChange < 0) return BUILDUP_TYPES.SHORT_COVERING;
    return BUILDUP_TYPES.NEUTRAL;
  }

  /**
   * Build feature vector from current market state
   */
  buildFeatures(marketState) {
    const {
      spot,
      pcr,
      oiChange,
      priceChange,
      vix,
      vixChange,
      fiiData,
      regime,
      dayOfWeek,
      timeToExpiry,
      totalCallOI,
      totalPutOI,
      atmIV,
      maxPain,
      spotChange1d,
      spotChange3d,
      spotChange5d
    } = marketState;

    const features = {
      timestamp: new Date().toISOString(),
      
      pcr: pcr || 1.0,
      pcrBand: this.classifyPCR(pcr || 1.0),
      
      oiChange: oiChange || 0,
      oiChangePct: spot ? ((oiChange || 0) / spot * 100) : 0,
      buildup: this.classifyBuildup(priceChange || 0, oiChange || 0),
      
      vix: vix || 0,
      vixChange: vixChange || 0,
      vixPctChange: vix ? ((vixChange || 0) / vix * 100) : 0,
      
      spot: spot || 0,
      spotChange1d: spotChange1d || 0,
      spotChange3d: spotChange3d || 0,
      spotChange5d: spotChange5d || 0,
      
      totalCallOI: totalCallOI || 0,
      totalPutOI: totalPutOI || 0,
      oiImbalance: totalCallOI && totalPutOI 
        ? (totalCallOI - totalPutOI) / (totalCallOI + totalPutOI) 
        : 0,
      
      atmIV: atmIV || 0,
      ivRank: this.computeIVRank(vix),
      ivPercentile: this.computeIVPercentile(vix),
      
      maxPain: maxPain || spot,
      maxPainDistance: spot && maxPain 
        ? Math.abs(maxPain - spot) / spot * 100 
        : 0,
      
      regime: regime || 'UNKNOWN',
      dayOfWeek: dayOfWeek !== undefined ? dayOfWeek : new Date().getDay(),
      timeToExpiry: timeToExpiry || 0,
      
      fiiLongRatio: fiiData?.ratio || 0.5,
      fiiNetPosition: fiiData?.net || 0,
      fiiBias: fiiData?.bias || 'NEUTRAL',

      // Phase 2: macro composite — replaces opaque fiiBias when present.
      fiiCompositeScore: marketState.fiiCompositeScore ?? 0,
      fiiCompositeBias: this._compositeBand(marketState.fiiCompositeScore ?? 0),
    };

    this.history.push(features);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }

    return features;
  }

  /**
   * Add rolling statistics features
   */
  addRollingFeatures(window = 5) {
    if (this.history.length < window) return null;

    const recent = this.history.slice(-window);
    const pcrValues = recent.map(f => f.pcr);
    const vixValues = recent.map(f => f.vix);
    const spotValues = recent.map(f => f.spot);

    const avg = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
    const std = arr => {
      const mean = avg(arr);
      return Math.sqrt(arr.reduce((sum, val) => sum + Math.pow(val - mean, 2), 0) / arr.length);
    };

    return {
      pcrMA5: avg(pcrValues),
      pcrStd5: std(pcrValues),
      vixMA5: avg(vixValues),
      vixStd5: std(vixValues),
      spotVolatility5d: std(spotValues) / avg(spotValues) * 100
    };
  }

  /**
   * Compute IV Rank (position relative to 52-week range)
   */
  computeIVRank(currentVix, historicalVix = []) {
    if (historicalVix.length === 0) return 50;
    const min = Math.min(...historicalVix);
    const max = Math.max(...historicalVix);
    if (max === min) return 50;
    return ((currentVix - min) / (max - min)) * 100;
  }

  /**
   * Compute IV Percentile (percentage of days below current)
   */
  computeIVPercentile(currentVix, historicalVix = []) {
    if (historicalVix.length === 0) return 50;
    const below = historicalVix.filter(v => v <= currentVix).length;
    return (below / historicalVix.length) * 100;
  }

  /**
   * Get lag features for specified lags
   */
  getLagFeatures(lags = [1, 3, 5, 10]) {
    const result = {};
    const history = this.history;

    for (const lag of lags) {
      if (history.length >= lag) {
        const pastFeature = history[history.length - lag];
        result[`pcr_lag${lag}`] = pastFeature?.pcr || 0;
        result[`vix_lag${lag}`] = pastFeature?.vix || 0;
        result[`spot_lag${lag}`] = pastFeature?.spot || 0;
      } else {
        result[`pcr_lag${lag}`] = 0;
        result[`vix_lag${lag}`] = 0;
        result[`spot_lag${lag}`] = 0;
      }
    }

    return result;
  }

  /**
   * Encode categorical features for ML
   */
  encodeForML(features) {
    const pcrBandMap = {
      'STRONGLY_BULLISH': 4,
      'BULLISH': 3,
      'NEUTRAL': 2,
      'BEARISH': 1,
      'STRONGLY_BEARISH': 0
    };

    const buildupMap = {
      'LONG_BUILDUP': 4,
      'SHORT_BUILDUP': 0,
      'LONG_UNWINDING': 1,
      'SHORT_COVERING': 3,
      'NEUTRAL': 2
    };

    const regimeMap = {
      'TRENDING_UP': 4,
      'TRENDING_DOWN': 0,
      'RANGE': 2,
      'BREAKOUT': 3,
      'VOLATILE': 1,
      'UNKNOWN': 2
    };

    return {
      pcr: features.pcr,
      pcrBand: pcrBandMap[features.pcrBand] || 2,
      oiChangePct: features.oiChangePct,
      buildup: buildupMap[features.buildup] || 2,
      vix: features.vix,
      vixPctChange: features.vixPctChange,
      spotChange1d: features.spotChange1d,
      spotChange3d: features.spotChange3d,
      spotVolatility5d: features.spotVolatility5d || 0,
      oiImbalance: features.oiImbalance,
      atmIV: features.atmIV,
      ivRank: features.ivRank || 50,
      ivPercentile: features.ivPercentile || 50,
      maxPainDistance: features.maxPainDistance,
      regime: regimeMap[features.regime] || 2,
      dayOfWeek: features.dayOfWeek,
      fiiLongRatio: features.fiiLongRatio,
      fiiNetPosition: features.fiiNetPosition
    };
  }

  /**
   * Save feature history to file
   */
  saveHistory(outputPath = 'data/proba-features.json') {
    const dir = path.dirname(outputPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(outputPath, JSON.stringify(this.history, null, 2));
    log.info(`Saved ${this.history.length} feature records to ${outputPath}`);
  }

  /**
   * Load feature history from file
   */
  loadHistory(inputPath = 'data/proba-features.json') {
    if (fs.existsSync(inputPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
        this.history = data;
        log.info(`Loaded ${this.history.length} feature records from ${inputPath}`);
        return true;
      } catch (e) {
        log.warn(`Failed to load features: ${e.message}`);
      }
    }
    return false;
  }

  getHistory() {
    return this.history;
  }
}

export default ProbaFeatures;