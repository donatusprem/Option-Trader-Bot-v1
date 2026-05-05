/**
 * XGBoost Meta-Filter — Stage 2 filter after confluence + LTF trigger fire
 * 
 * Loads trained model and scores: confluence + zone + AVWAP-distance + VP-zone + OI-class + ToD + VIX + regime
 * 
 * v1.0 — Implements gradient boosting classifier (XGBoost-style) using ml-cart
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DecisionTreeClassifier } from 'ml-cart';
import { createLogger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('MetaFilter');

const MODELS_DIR = path.resolve(__dirname, '../../data_bank/xgb-models');

// Gradient Boosting Classifier (same as training)
class GradientBoostingClassifier {
  constructor(options = {}) {
    this.nEstimators = options.nEstimators || 50;
    this.learningRate = options.learningRate || 0.1;
    this.maxDepth = options.maxDepth || 3;
    this.initialPrediction = 0;
    this.trees = [];
  }

  predictProba(X) {
    let predictions = new Array(X.length).fill(this.initialPrediction);
    
    for (const tree of this.trees) {
      const treePreds = tree.predict(X);
      predictions = predictions.map((pred, idx) => pred + this.learningRate * treePreds[idx]);
    }
    
    return predictions.map(p => ({
      class0: 1 / (1 + Math.exp(p)),
      class1: Math.exp(p) / (1 + Math.exp(p)),
    }));
  }

  predict(X) {
    const probas = this.predictProba(X);
    return probas.map(p => p.class1 >= 0.5 ? 1 : 0);
  }

  static fromJSON(data) {
    const model = new GradientBoostingClassifier({
      nEstimators: data.nEstimators,
      learningRate: data.learningRate,
      maxDepth: data.maxDepth,
    });
    model.initialPrediction = data.initialPrediction;
    model.trees = data.model.trees.map(t => DecisionTreeClassifier.import(t));
    return model;
  }
}

export class MetaFilter {
  constructor(options = {}) {
    this.enabled = options.enabled ?? true;
    this.minScore = options.minScore ?? 0.5;  // Minimum probability to approve trade
    this.confluenceWeight = options.confluenceWeight ?? 0.25;
    this.vixWeight = options.vixWeight ?? 0.15;
    this.regimeWeight = options.regimeWeight ?? 0.20;
    
    this.model = null;
    this.modelInfo = null;
    this.featureCols = [
      'confluence', 'zoneType', 'avwapDist', 'vpZone', 
      'oiClass', 'tod', 'vix', 'regime', 'spotMomentum', 'volumeRatio'
    ];
    
    this.loadModel();
  }

  /**
   * Load the latest trained model
   */
  loadModel() {
    const modelPath = path.join(MODELS_DIR, 'latest.json');
    
    if (!fs.existsSync(modelPath)) {
      log.warn('No trained model found. Meta-filter disabled.');
      this.enabled = false;
      return;
    }
    
    try {
      const data = JSON.parse(fs.readFileSync(modelPath, 'utf-8'));
      this.model = GradientBoostingClassifier.fromJSON(data);
      this.modelInfo = {
        window: data.window,
        accuracy: data.accuracy,
        baselineAccuracy: data.baselineAccuracy,
        beatsBaseline: data.beatsBaseline,
        featureCols: data.featureCols,
      };
      
      log.info(`Meta-filter loaded: ${data.window} | Accuracy: ${(data.accuracy * 100).toFixed(1)}% vs Baseline ${(data.baselineAccuracy * 100).toFixed(1)}%`);
    } catch (e) {
      log.error('Failed to load model', { error: e.message });
      this.enabled = false;
    }
  }

  /**
   * Extract features from trade/regime/market data
   */
  extractFeatures(trade, regime, marketData) {
    return {
      confluence: trade.signal?.score ?? trade.confluenceScore ?? 0,
      zoneType: this._encodeZoneType(trade.setupType),
      avwapDist: this._calcAVWAPDistance(trade, marketData),
      vpZone: this._encodeVPZone(trade.vpZone),
      oiClass: this._encodeOIBuildup(trade.buildup),
      tod: this._extractTimeOfDay(trade.timestamp),
      vix: marketData.indiaVIX ?? 20,
      regime: this._encodeRegime(regime?.regime),
      spotMomentum: this._calcMomentum(marketData),
      volumeRatio: trade.volumeRatio ?? 1,
    };
  }

  _encodeZoneType(type) {
    const map = { 'FVG': 0, 'OrderBlock': 1, 'LiquiditySweep': 2, 'MicroBoS': 3 };
    return map[type] ?? 4;
  }

  _calcAVWAPDistance(trade, marketData) {
    const spot = marketData.niftySpot;
    const sessionAVWAP = trade.vwap?.sessionVWAP || marketData.sessionVWAP || spot;
    if (!spot || !sessionAVWAP) return 0;
    return Math.abs((spot - sessionAVWAP) / spot * 100);
  }

  _encodeVPZone(zone) {
    const map = { 'VALUE': 0, 'POC': 1, 'EXTREME_BULLISH': 2, 'EXTREME_BEARISH': 3 };
    return map[zone] ?? 4;
  }

  _encodeOIBuildup(buildup) {
    const map = { 'Long Buildup': 0, 'Short Build': 1, 'Long Unwinding': 2, 'Short Covering': 3 };
    return map[buildup] ?? 4;
  }

  _extractTimeOfDay(timestamp) {
    if (!timestamp) return 3;
    const hour = new Date(timestamp).getUTCHours() + 5.5;
    if (hour < 11) return 0;
    if (hour < 13) return 1;
    if (hour < 15) return 2;
    return 3;
  }

  _encodeRegime(regime) {
    const map = { 'TRENDING_UP': 0, 'TRENDING_DOWN': 1, 'BREAKOUT': 2, 'RANGEBOUND': 3, 'HIGH_VOLATILE': 4 };
    return map[regime] ?? 5;
  }

  _calcMomentum(marketData) {
    const candles = marketData.historicalCandles;
    if (!candles || candles.length < 5) return 0;
    
    const recent = candles.slice(-5);
    const first = recent[0].close;
    const last = recent[recent.length - 1].close;
    
    return (last - first) / first * 100;
  }

  /**
   * Score a trade recommendation
   * Returns: { approved, score, reason, details }
   */
  score(trade, regime, marketData) {
    if (!this.enabled || !this.model) {
      return { approved: true, score: 1.0, reason: 'meta-filter-disabled', details: null };
    }

    // Extract features
    const features = this.extractFeatures(trade, regime, marketData);
    
    // Build feature vector in correct order
    const featureVector = this.featureCols.map(f => features[f]);
    
    // Get prediction
    const proba = this.model.predictProba([featureVector])[0];
    const winProbability = proba.class1;
    const score = winProbability;

    // Apply monotonic constraints (domain knowledge)
    // VIX above 30 should reduce confidence (high vol = uncertainty)
    if (features.vix > 30) {
      return {
        approved: false,
        score: score * 0.7,
        reason: 'vix-spike',
        details: { vix: features.vix, baseScore: score }
      };
    }

    // Regimes that typically work better
    const goodRegimes = ['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT'];
    if (regime?.regime && !goodRegimes.includes(regime.regime)) {
      return {
        approved: false,
        score: score * 0.8,
        reason: 'poor-regime',
        details: { regime: regime.regime, baseScore: score }
      };
    }

    // Minimum confluence requirement
    if (features.confluence < 2) {
      return {
        approved: false,
        score: score * 0.6,
        reason: 'low-confluence',
        details: { confluence: features.confluence, baseScore: score }
      };
    }

    // Hard threshold
    if (score < this.minScore) {
      return {
        approved: false,
        score,
        reason: 'below-threshold',
        details: { threshold: this.minScore, baseScore: score }
      };
    }

    // Approve
    return {
      approved: true,
      score,
      reason: 'approved',
      details: {
        winProbability: winProbability.toFixed(2),
        features
      }
    };
  }

  /**
   * Get model info for dashboard
   */
  getInfo() {
    return {
      enabled: this.enabled,
      loaded: !!this.model,
      modelInfo: this.modelInfo,
      config: {
        minScore: this.minScore,
        confluenceWeight: this.confluenceWeight,
        vixWeight: this.vixWeight,
        regimeWeight: this.regimeWeight,
      }
    };
  }

  /**
   * Reload model (e.g., after retraining)
   */
  reload() {
    this.loadModel();
  }
}

export default MetaFilter;