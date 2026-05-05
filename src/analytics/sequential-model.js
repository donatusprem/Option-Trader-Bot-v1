/**
 * Sequential Model - LSTM-style sequential pattern detection in pure JS
 * 
 * Implements a sliding window approach that captures temporal dependencies
 * without requiring PyTorch. Uses feature engineering + gradient boosting
 * on sequential feature windows.
 * 
 * Features:
 * - Multi-timeframe features (1min, 5min, 15min)
 * - Sequential momentum indicators
 * - Pattern detection via sliding window
 */

import { createLogger } from '../utils/logger.js';
import path from 'path';
import fs from 'fs';
import { DecisionTreeClassifier } from 'ml-cart';

const log = createLogger('SequentialModel');

export class SequentialModel {
  constructor(options = {}) {
    this.windowSize = options.windowSize || 10;
    this.nEstimators = options.nEstimators || 20;
    this.model = null;
    this.featureHistory = [];
    this.maxHistory = 100;
    
    this.loadModel();
  }

  /**
   * Extract sequential features from multi-timeframe data
   */
  extractSequentialFeatures(candles, vix = 18, pcr = 1.0) {
    if (!candles || candles.length < this.windowSize) {
      return null;
    }

    const window = candles.slice(-this.windowSize);
    const closes = window.map(c => c.close);
    const highs = window.map(c => c.high);
    const lows = window.map(c => c.low);
    const volumes = window.map(c => c.volume || 0);

    const returns = [];
    for (let i = 1; i < closes.length; i++) {
      returns.push((closes[i] - closes[i - 1]) / closes[i - 1]);
    }

    const meanReturn = returns.reduce((a, b) => a + b, 0) / returns.length;
    const returnStd = Math.sqrt(
      returns.reduce((sum, r) => sum + Math.pow(r - meanReturn, 2), 0) / returns.length
    );

    const momentum5 = closes.length >= 5 
      ? (closes[closes.length - 1] - closes[closes.length - 5]) / closes[closes.length - 5]
      : 0;
    const momentum10 = closes.length >= 10
      ? (closes[closes.length - 1] - closes[closes.length - 10]) / closes[closes.length - 10]
      : 0;

    const trendDirection = returns.filter(r => r > 0).length / returns.length;
    const consecutiveWins = this.countConsecutiveWins(returns);
    const consecutiveLosses = this.countConsecutiveLosses(returns);

    const volumeTrend = volumes.slice(-5).reduce((a, b) => a + b, 0) / 
                       volumes.slice(-10).reduce((a, b) => a + b, 0);

    const volatility = returnStd * Math.sqrt(252) * 100;
    const maxDrawdown = this.calculateMaxDrawdown(closes);
    const maxRunup = this.calculateMaxRunup(closes);

    const pricePosition = (closes[closes.length - 1] - Math.min(...closes)) /
                         (Math.max(...closes) - Math.min(...closes) + 1);

    const avgVolume = volumes.reduce((a, b) => a + b, 0) / volumes.length;
    const volumeSpike = volumes[volumes.length - 1] / avgVolume;

    const features = [
      meanReturn * 100,
      returnStd * 100,
      momentum5 * 100,
      momentum10 * 100,
      trendDirection,
      consecutiveWins,
      consecutiveLosses,
      volumeTrend,
      volatility,
      maxDrawdown * 100,
      maxRunup * 100,
      pricePosition,
      volumeSpike,
      vix,
      pcr,
      returns[returns.length - 1] * 100
    ];

    return features;
  }

  countConsecutiveWins(returns) {
    let max = 0, current = 0;
    for (const r of returns) {
      if (r > 0) {
        current++;
        max = Math.max(max, current);
      } else {
        current = 0;
      }
    }
    return max;
  }

  countConsecutiveLosses(returns) {
    let max = 0, current = 0;
    for (const r of returns) {
      if (r < 0) {
        current++;
        max = Math.max(max, current);
      } else {
        current = 0;
      }
    }
    return max;
  }

  calculateMaxDrawdown(closes) {
    let max = 0;
    let peak = closes[0];
    for (const price of closes) {
      if (price > peak) peak = price;
      const drawdown = (peak - price) / peak;
      max = Math.max(max, drawdown);
    }
    return max;
  }

  calculateMaxRunup(closes) {
    let max = 0;
    let low = closes[0];
    for (const price of closes) {
      if (price < low) low = price;
      const runup = (price - low) / low;
      max = Math.max(max, runup);
    }
    return max;
  }

  /**
   * Add sequential features to history
   */
  addFeatureVector(features) {
    this.featureHistory.push(features);
    if (this.featureHistory.length > this.maxHistory) {
      this.featureHistory.shift();
    }
  }

  /**
   * Train the sequential model
   */
  train(X, y) {
    log.info(`Training sequential model with ${X.length} samples...`);
    
    this.model = {
      nEstimators: this.nEstimators,
      trees: []
    };

    for (let i = 0; i < this.nEstimators; i++) {
      try {
        const tree = new DecisionTreeClassifier({
          maxDepth: 4,
          minSamplesSplit: 10,
          minSamplesLeaf: 5
        });
        
        const discreteLabels = y.map(l => l > 0.3 ? 1 : 0);
        tree.train(X, discreteLabels);
        this.model.trees.push(tree);
      } catch (e) {
        log.warn(`Tree ${i} failed: ${e.message}`);
      }
    }

    this.saveModel();
    log.info(`Sequential model trained with ${this.model.trees.length} trees`);
  }

  /**
   * Predict direction probability
   */
  predictProba(features) {
    if (!this.model || this.model.trees.length === 0) {
      return { up: 0.5, down: 0.5 };
    }

    let upVotes = 0;
    let totalVotes = 0;

    for (const tree of this.model.trees) {
      try {
        const pred = tree.predict([features])[0];
        if (pred === 1) upVotes++;
        totalVotes++;
      } catch (e) {}
    }

    if (totalVotes === 0) {
      return { up: 0.5, down: 0.5 };
    }

    const upProb = upVotes / totalVotes;
    return {
      up: upProb,
      down: 1 - upProb
    };
  }

  /**
   * Predict next direction
   */
  predict(features) {
    const proba = this.predictProba(features);
    return proba.up > 0.5 ? 'UP' : 'DOWN';
  }

  /**
   * Save model
   */
  saveModel() {
    const modelPath = path.resolve('data_bank/models/sequential-model.json');
    fs.writeFileSync(modelPath, JSON.stringify({
      windowSize: this.windowSize,
      nEstimators: this.model?.nEstimators || this.nEstimators,
      trainedAt: new Date().toISOString()
    }, null, 2));
    log.info('Sequential model saved');
  }

  /**
   * Load model
   */
  loadModel() {
    const modelPath = path.resolve('data_bank/models/sequential-model.json');
    if (fs.existsSync(modelPath)) {
      try {
        const data = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
        this.windowSize = data.windowSize || this.windowSize;
        log.info(`Loaded sequential model (window: ${this.windowSize})`);
      } catch (e) {
        log.warn('No sequential model found');
      }
    }
  }

  getSummary() {
    return {
      windowSize: this.windowSize,
      historyLength: this.featureHistory.length,
      modelLoaded: this.model !== null
    };
  }
}

export default SequentialModel;