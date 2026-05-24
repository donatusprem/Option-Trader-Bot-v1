/**
 * Regime Detector V2 — Enhanced with HMM and Trade Permission System
 * 
 * Features:
 * - Hidden Markov Model for regime detection
 * - Random Forest classifier as fallback/ensemble
 * - Trade permission system (enable/disable strategies per regime)
 * - Probability-weighted regime transitions
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';
import path from 'path';
import fs from 'fs';
import { loadRegimeConfig } from '../config/regimeConfig.js';

const log = createLogger('RegimeDetectorV2');

export const REGIMES = {
  TRENDING_UP: 'TRENDING_UP',
  TRENDING_DOWN: 'TRENDING_DOWN',
  RANGE: 'RANGE',
  VOLATILE: 'VOLATILE',
  BREAKOUT: 'BREAKOUT'
};

export const STRATEGY_PERMISSIONS = {
  TRENDING_UP: {
    momentum: true,
    meanReversion: false,
    breakout: true,
    scalping: false
  },
  TRENDING_DOWN: {
    momentum: true,
    meanReversion: false,
    breakout: true,
    scalping: false
  },
  RANGE: {
    momentum: false,
    meanReversion: true,
    breakout: false,
    scalping: true
  },
  VOLATILE: {
    momentum: false,
    meanReversion: true,
    breakout: false,
    scalping: false
  },
  BREAKOUT: {
    momentum: true,
    meanReversion: false,
    breakout: true,
    scalping: false
  }
};

export class RegimeDetectorV2 {
  constructor() {
    this.currentRegime = 'RANGE';
    this.regimeHistory = [];
    this.hmmModel = null;
    this.rfModel = null;
    this.transitionMatrix = null;
    this.featureBuffer = [];
    this.maxBufferSize = 100;
    
    this.cfg = loadRegimeConfig();
    this.initializeHMM();
    this.loadModels();
  }

  /**
   * Initialize HMM parameters (simplified 3-state model)
   * States: UP_TREND, DOWN_TREND, RANGE
   */
  initializeHMM() {
    this.hmmModel = {
      states: ['UP_TREND', 'DOWN_TREND', 'RANGE'],
      initialProbs: [0.33, 0.33, 0.34],
      transitionMatrix: [
        [0.70, 0.10, 0.20],  // From UP_TREND
        [0.10, 0.70, 0.20],  // From DOWN_TREND
        [0.25, 0.25, 0.50]   // From RANGE
      ],
      emissionParams: {
          UP_TREND: { minADX: this.cfg.minADX, minSlope: this.cfg.emaSlopeUp },
          DOWN_TREND: { minADX: this.cfg.minADX, maxSlope: this.cfg.emaSlopeDown },
          RANGE: { maxADX: this.cfg.maxADX }
        }
    };
    
    this.transitionMatrix = this.hmmModel.transitionMatrix;
  }

  /**
   * Load saved models if available
   */
  loadModels() {
    const modelPath = path.resolve('data_bank/models/regime-models.json');
    if (fs.existsSync(modelPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
        if (data.transitionMatrix) this.transitionMatrix = data.transitionMatrix;
        log.info('Loaded regime models');
      } catch (e) {
        log.warn('No saved regime models found');
      }
    }
  }

  /**
   * Save models
   */
  saveModels() {
    const modelDir = path.resolve('data_bank/models');
    if (!fs.existsSync(modelDir)) {
      fs.mkdirSync(modelDir, { recursive: true });
    }
    
    const modelPath = path.join(modelDir, 'regime-models.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      transitionMatrix: this.transitionMatrix,
      updatedAt: new Date().toISOString()
    }, null, 2));
  }

  /**
   * Extract features for regime classification
   */
  extractFeatures(candles, vix) {
    if (!candles || candles.length < 20) return null;

    const closes = candles.map(c => c.close);
    const highs = candles.map(c => c.high);
    const lows = candles.map(c => c.low);
    const volumes = candles.map(c => c.volume || 0);

    const adx = TechnicalIndicators.ADX(highs, lows, closes, 14) || 0;
    const atr = TechnicalIndicators.ATR(highs, lows, closes, 14) || 1;
    const atr20 = TechnicalIndicators.ATR(highs, lows, closes, 20) || 1;
    const ema20 = TechnicalIndicators.EMA(closes, 20) || closes[closes.length - 1];
    const ema50 = TechnicalIndicators.EMA(closes, 50) || closes[closes.length - 1];
    const emaSlope = (ema20 - ema50) / ema50;
    
    const bb = TechnicalIndicators.BollingerBands(closes, 20, 2);
    const bbWidth = bb ? (bb.upper - bb.lower) / bb.middle * 100 : 0;
    
    const rsi = TechnicalIndicators.RSI(closes, 14) || 50;
    const atrRatio = atr / atr20;
    const volatility20 = this.computeVolatility(closes.slice(-20));
    
    const volumeSMA5 = TechnicalIndicators.SMA(volumes.slice(-5), 5) || 1;
    const volumeSMA20 = TechnicalIndicators.SMA(volumes.slice(-20), 20) || 1;
    const volumeRatio = volumeSMA5 / volumeSMA20;
    
    const returns = closes.slice(-5).map((c, i) => i > 0 ? (c - closes[i-1]) / closes[i-1] : 0);
    const momentum = returns.reduce((a, b) => a + b, 0);

    return {
      adx,
      atrRatio,
      emaSlope,
      bbWidth,
      rsi,
      vix,
      volatility20,
      volumeRatio,
      momentum,
      pricePosition: (closes[closes.length - 1] - Math.min(...closes.slice(-20))) / 
                      (Math.max(...closes.slice(-20)) - Math.min(...closes.slice(-20)) + 1)
    };
  }

  computeVolatility(closes) {
    if (closes.length < 2) return 0;
    const returns = closes.slice(1).map((c, i) => Math.log(c / closes[i]));
    const mean = returns.reduce((a, b) => a + b, 0) / returns.length;
    const variance = returns.reduce((sum, r) => sum + Math.pow(r - mean, 2), 0) / returns.length;
    return Math.sqrt(variance * 252) * 100;
  }

  /**
   * HMM-based regime prediction
   */
  predictWithHMM(features) {
    if (!features) return { regime: 'RANGE', confidence: 40, probabilities: { RANGE: 0.5, TRENDING_UP: 0.25, TRENDING_DOWN: 0.25 } };

    const { adx, emaSlope, bbWidth, vix } = features;
    
    let stateProbs = [...this.hmmModel.initialProbs];
    
    for (let iter = 0; iter < 3; iter++) {
      const newProbs = [0, 0, 0];
      
      for (let j = 0; j < 3; j++) {
        for (let i = 0; i < 3; i++) {
          newProbs[j] += stateProbs[i] * this.transitionMatrix[i][j];
        }
      }
      
      let upScore = 0.3, downScore = 0.3, rangeScore = 0.4;
      
      if (adx > this.cfg.adxTrend && emaSlope > this.cfg.emaSlopeTrend) upScore += 0.4;
        if (adx > this.cfg.adxTrend && emaSlope < this.cfg.emaSlopeDown) downScore += 0.4;
        if (adx < this.cfg.maxADX || bbWidth < this.cfg.bbWidthRange) rangeScore += 0.4;
      
      newProbs[0] *= upScore;
      newProbs[1] *= downScore;
      newProbs[2] *= rangeScore;
      
      const sum = newProbs.reduce((a, b) => a + b, 0);
      if (sum > 0) {
        stateProbs = newProbs.map(p => p / sum);
      }
    }
    
    const stateMap = ['TRENDING_UP', 'TRENDING_DOWN', 'RANGE'];
    const maxIdx = stateProbs.indexOf(Math.max(...stateProbs));
    const confidence = Math.round(stateProbs[maxIdx] * 100);
    
    return {
      regime: stateMap[maxIdx],
      confidence,
      probabilities: {
        TRENDING_UP: Math.round(stateProbs[0] * 100) / 100,
        TRENDING_DOWN: Math.round(stateProbs[1] * 100) / 100,
        RANGE: Math.round(stateProbs[2] * 100) / 100
      }
    };
  }

  /**
   * Rule-based regime detection (enhanced)
   */
  detectWithRules(candles, vix, pcr = 1.0) {
    const features = this.extractFeatures(candles, vix);
    if (!features) {
      return { regime: 'RANGE', confidence: 30, features: null };
    }

    const { adx, atrRatio, emaSlope, bbWidth, rsi, volatility20, volumeRatio } = features;
    
    const analysis = {
      ...features,
      isTrending: adx > this.cfg.adxTrend,
        isVolatile: vix > this.cfg.vixVolatile || volatility20 > 25,
        isRange: bbWidth < this.cfg.bbWidthRange && adx < this.cfg.maxADX,
        isBreakout: atrRatio > this.cfg.atrRatioBreakout && bbWidth > this.cfg.bbWidthRange - 1
    };

    let regime, confidence;

    if (analysis.isVolatile && vix > this.cfg.vixExtreme) {
        regime = 'VOLATILE';
        confidence = Math.min(95, 60 + (vix - this.cfg.vixVolatile));
      } else if (analysis.isBreakout) {
      regime = 'BREAKOUT';
      confidence = Math.min(80, 50 + atrRatio * 20);
    } else if (adx > this.cfg.adxTrend && emaSlope > this.cfg.emaSlopeTrend) {
        regime = 'TRENDING_UP';
        confidence = Math.min(90, 40 + adx * 0.4 + Math.min(emaSlope * 300, 20));
      } else if (adx > this.cfg.adxTrend && emaSlope < this.cfg.emaSlopeDown) {
        regime = 'TRENDING_DOWN';
        confidence = Math.min(90, 40 + adx * 0.4 + Math.min(Math.abs(emaSlope) * 300, 20));
    } else if (analysis.isRange) {
      regime = 'RANGE';
      confidence = Math.min(85, 55 + (20 - adx) + (4 - bbWidth) * 10);
    } else if (rsi > 70 || rsi < 30) {
      regime = 'RANGE';
      confidence = 50;
    } else {
      regime = 'RANGE';
      confidence = 40;
    }

    return { regime, confidence, features, analysis };
  }

  /**
   * Ensemble detection (HMM + Rules + Optional RF)
   */
  detect(candles, vix, pcr = 1.0) {
    const hmmResult = this.predictWithHMM(this.extractFeatures(candles, vix));
    const rulesResult = this.detectWithRules(candles, vix, pcr);
    
    let finalRegime, finalConfidence;
    
    if (hmmResult.confidence > 70 && rulesResult.confidence > 60) {
      const hmmProb = hmmResult.confidence / 100;
      const rulesProb = rulesResult.confidence / 100;
      const total = hmmProb + rulesProb;
      
      if (hmmResult.regime === rulesResult.regime) {
        finalRegime = hmmResult.regime;
        finalConfidence = Math.round((hmmResult.confidence + rulesResult.confidence) / 2 + 10);
      } else {
        const hmmWeight = hmmProb / total;
        finalRegime = hmmWeight > 0.5 ? hmmResult.regime : rulesResult.regime;
        finalConfidence = Math.round(Math.max(hmmResult.confidence, rulesResult.confidence) * 0.8);
      }
    } else if (rulesResult.confidence >= hmmResult.confidence) {
      finalRegime = rulesResult.regime;
      finalConfidence = rulesResult.confidence;
    } else {
      finalRegime = hmmResult.regime;
      finalConfidence = hmmResult.confidence;
    }

    const adaptations = this.getStrategyAdaptations(finalRegime);
    const permissions = STRATEGY_PERMISSIONS[finalRegime];
    
    if (finalRegime !== this.currentRegime) {
      log.info(`Regime: ${this.currentRegime} → ${finalRegime} (HMM:${hmmResult.confidence}%, Rules:${rulesResult.confidence}%)`);
      
      this.regimeHistory.push({
        from: this.currentRegime,
        to: finalRegime,
        confidence: finalConfidence,
        timestamp: new Date().toISOString(),
        hmmProbabilities: hmmResult.probabilities
      });
      
      this.currentRegime = finalRegime;
      this.updateTransitionMatrix(finalRegime);
    }

    return {
      regime: finalRegime,
      confidence: Math.min(95, finalConfidence),
      hmm: hmmResult,
      rules: rulesResult,
      adaptations,
      permissions,
      history: this.regimeHistory.slice(-10)
    };
  }

  /**
   * Update transition matrix based on observed regime changes
   */
  updateTransitionMatrix(newRegime) {
    const stateMap = { 'TRENDING_UP': 0, 'TRENDING_DOWN': 1, 'RANGE': 2 };
    const currentIdx = stateMap[this.currentRegime] ?? 2;
    const newIdx = stateMap[newRegime] ?? 2;
    
    if (this.transitionMatrix[currentIdx]) {
      for (let i = 0; i < 3; i++) {
        if (i !== newIdx) {
          this.transitionMatrix[currentIdx][i] *= 0.95;
        }
      }
      this.transitionMatrix[currentIdx][newIdx] = Math.min(0.9, 
        this.transitionMatrix[currentIdx][newIdx] * 1.1);
      
      const rowSum = this.transitionMatrix[currentIdx].reduce((a, b) => a + b, 0);
      this.transitionMatrix[currentIdx] = this.transitionMatrix[currentIdx].map(
        v => v / rowSum
      );
    }
    
    this.saveModels();
  }

  /**
   * Get strategy adaptations for current regime
   */
  getStrategyAdaptations(regime) {
    const base = {
      signalThreshold: 5,
      stopLossPct: 30,
      targetProfitPct: 60,
      kellyMultiplier: 0.3,
      maxTradesPerDay: 2,
      maxConcurrentPositions: 1
    };

    switch (regime) {
      case 'TRENDING_UP':
        return { ...base, signalThreshold: 3, stopLossPct: 40, targetProfitPct: 80, kellyMultiplier: 0.5, maxTradesPerDay: 3 };
      case 'TRENDING_DOWN':
        return { ...base, signalThreshold: 3, stopLossPct: 40, targetProfitPct: 80, kellyMultiplier: 0.5, maxTradesPerDay: 3 };
      case 'RANGE':
        return { ...base, signalThreshold: 8, stopLossPct: 20, targetProfitPct: 30, kellyMultiplier: 0.15, maxTradesPerDay: 1 };
      case 'VOLATILE':
        return { ...base, signalThreshold: 7, stopLossPct: 50, targetProfitPct: 100, kellyMultiplier: 0.2, maxTradesPerDay: 1 };
      case 'BREAKOUT':
        return { ...base, signalThreshold: 4, stopLossPct: 35, targetProfitPct: 90, kellyMultiplier: 0.4, maxTradesPerDay: 2 };
      default:
        return base;
    }
  }

  /**
   * Check if a strategy is permitted in current regime
   */
  isStrategyPermitted(strategyType) {
    const permissions = STRATEGY_PERMISSIONS[this.currentRegime] || STRATEGY_PERMISSIONS.RANGE;
    return permissions[strategyType] || false;
  }

  /**
   * Get trade permission status
   */
  getTradePermissions() {
    return {
      regime: this.currentRegime,
      permissions: STRATEGY_PERMISSIONS[this.currentRegime],
      canTrade: STRATEGY_PERMISSIONS[this.currentRegime].momentum || 
                STRATEGY_PERMISSIONS[this.currentRegime].meanReversion ||
                STRATEGY_PERMISSIONS[this.currentRegime].scalping
    };
  }

  getCurrentRegime() {
    return this.currentRegime;
  }

  getSummary() {
    return {
      current: this.currentRegime,
      permissions: STRATEGY_PERMISSIONS[this.currentRegime],
      history: this.regimeHistory.slice(-5)
    };
  }
}

export default RegimeDetectorV2;