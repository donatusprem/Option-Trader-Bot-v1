/**
 * Probability Engine
 * 
 * Computes directional probability based on:
 * - Conditional probability tables (historical)
 * - Current market state features
 * - XGBoost model predictions
 * - Confluence signal adjustments
 */

import { createLogger } from '../utils/logger.js';
import path from 'path';
import fs from 'fs';
import ProbaFeatures, { PCR_BANDS, BUILDUP_TYPES } from './proba-features.js';

const log = createLogger('ProbabilityEngine');

export class ProbabilityEngine {
  constructor() {
    this.features = new ProbaFeatures();
    this.probabilityTables = null;
    this.model = null;
    this.historicalOutcomes = [];
    
    this.loadProbabilityTables();
  }

  /**
   * Load precomputed probability tables
   */
  loadProbabilityTables() {
    const tablePath = path.resolve('data/probability-tables.json');
    if (fs.existsSync(tablePath)) {
      try {
        this.probabilityTables = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
        log.info('Loaded probability tables');
      } catch (e) {
        log.warn('No probability tables found, using defaults');
        this.probabilityTables = this.getDefaultTables();
      }
    } else {
      this.probabilityTables = this.getDefaultTables();
    }
  }

  /**
   * Default probability tables based on historical patterns
   */
  getDefaultTables() {
    return {
      pcrBand: {
        'STRONGLY_BULLISH': { up: 0.65, down: 0.20, flat: 0.15 },
        'BULLISH': { up: 0.58, down: 0.25, flat: 0.17 },
        'NEUTRAL': { up: 0.45, down: 0.40, flat: 0.15 },
        'BEARISH': { up: 0.30, down: 0.55, flat: 0.15 },
        'STRONGLY_BEARISH': { up: 0.18, down: 0.70, flat: 0.12 }
      },
      buildup: {
        'LONG_BUILDUP': { up: 0.68, down: 0.18, flat: 0.14 },
        'SHORT_BUILDUP': { up: 0.20, down: 0.65, flat: 0.15 },
        'LONG_UNWINDING': { up: 0.30, down: 0.50, flat: 0.20 },
        'SHORT_COVERING': { up: 0.50, down: 0.30, flat: 0.20 },
        'NEUTRAL': { up: 0.45, down: 0.40, flat: 0.15 }
      },
      fiiBias: {
        'Strongly Bullish': { up: 0.70, down: 0.18, flat: 0.12 },
        'Bullish': { up: 0.60, down: 0.25, flat: 0.15 },
        'Neutral': { up: 0.45, down: 0.40, flat: 0.15 },
        'Bearish': { up: 0.25, down: 0.60, flat: 0.15 },
        'Strongly Bearish': { up: 0.15, down: 0.75, flat: 0.10 },
        'Institutional Synergy': { up: 0.75, down: 0.15, flat: 0.10 }
      },
      regime: {
        'TRENDING_UP': { up: 0.70, down: 0.18, flat: 0.12 },
        'TRENDING_DOWN': { up: 0.18, down: 0.70, flat: 0.12 },
        'RANGE': { up: 0.40, down: 0.40, flat: 0.20 },
        'BREAKOUT': { up: 0.55, down: 0.35, flat: 0.10 },
        'VOLATILE': { up: 0.35, down: 0.50, flat: 0.15 }
      },
      combined: {}
    };
  }

  /**
   * Compute probability from current market state
   */
  computeProbability(marketState, confluenceSignal = null) {
    const features = this.features.buildFeatures(marketState);
    const rollingFeatures = this.features.addRollingFeatures(5);
    const lagFeatures = this.features.getLagFeatures([1, 3, 5]);
    
    const mergedFeatures = { ...features, ...rollingFeatures, ...lagFeatures };
    const encoded = this.features.encodeForML(mergedFeatures);
    
    let probs = this.computeTableProbability(mergedFeatures);
    
    if (this.model) {
      const modelProbs = this.predictWithModel(encoded);
      probs = this.blendProbabilities(probs, modelProbs, 0.4);
    }
    
    if (confluenceSignal) {
      probs = this.applyConfluenceAdjustment(probs, confluenceSignal);
    }
    
    const confidence = this.computeConfidence(probs, mergedFeatures);
    const direction = probs.up > probs.down ? 'UP' : probs.down > probs.up ? 'DOWN' : 'FLAT';
    
    return {
      direction,
      probabilities: probs,
      confidence,
      features: mergedFeatures,
      encoded
    };
  }

  /**
   * Compute probability from lookup tables
   */
  computeTableProbability(features) {
    const { pcrBand, buildup, regime, fiiBias } = features;
    
    const pcrProbs = this.probabilityTables.pcrBand[pcrBand] || { up: 0.45, down: 0.40, flat: 0.15 };
    const buildupProbs = this.probabilityTables.buildup[buildup] || { up: 0.45, down: 0.40, flat: 0.15 };
    const regimeProbs = this.probabilityTables.regime[regime] || { up: 0.45, down: 0.40, flat: 0.15 };
    
    // Phase 2: prefer macro-composite-derived band when present; legacy fiiBias
    // is the fallback so this is non-breaking.
    let fiiKey = features.fiiCompositeBias || fiiBias || 'Neutral';
    if (typeof fiiKey === 'string' && fiiKey.includes('Institutional')) fiiKey = 'Institutional Synergy';
    const fiiProbs = this.probabilityTables.fiiBias[fiiKey] || { up: 0.45, down: 0.40, flat: 0.15 };
    
    const weights = { pcr: 0.25, buildup: 0.30, regime: 0.20, fii: 0.25 };
    
    const combined = {
      up: pcrProbs.up * weights.pcr + buildupProbs.up * weights.buildup + 
          regimeProbs.up * weights.regime + fiiProbs.up * weights.fii,
      down: pcrProbs.down * weights.pcr + buildupProbs.down * weights.buildup + 
            regimeProbs.down * weights.regime + fiiProbs.down * weights.fii,
      flat: pcrProbs.flat * weights.pcr + buildupProbs.flat * weights.buildup + 
            regimeProbs.flat * weights.regime + fiiProbs.flat * weights.fii
    };
    
    const total = combined.up + combined.down + combined.flat;
    return {
      up: combined.up / total,
      down: combined.down / total,
      flat: combined.flat / total
    };
  }

  /**
   * Blend table probability with model probability
   */
  blendProbabilities(tableProb, modelProb, modelWeight) {
    return {
      up: tableProb.up * (1 - modelWeight) + modelProb.up * modelWeight,
      down: tableProb.down * (1 - modelWeight) + modelProb.down * modelWeight,
      flat: tableProb.flat * (1 - modelWeight) + modelProb.flat * modelWeight
    };
  }

  /**
   * Apply confluence signal adjustment
   */
  applyConfluenceAdjustment(probs, confluence) {
    const directionMultiplier = confluence.direction === 'BULLISH' ? 1.1 :
                                 confluence.direction === 'BEARISH' ? 0.9 : 1.0;
    
    let adjusted = { ...probs };
    
    if (confluence.direction === 'BULLISH') {
      adjusted.up = Math.min(0.95, probs.up * (1 + confluence.score * 0.1));
      adjusted.down = probs.down * 0.9;
    } else if (confluence.direction === 'BEARISH') {
      adjusted.down = Math.min(0.95, probs.down * (1 + confluence.score * 0.1));
      adjusted.up = probs.up * 0.9;
    }
    
    const total = adjusted.up + adjusted.down + adjusted.flat;
    return {
      up: adjusted.up / total,
      down: adjusted.down / total,
      flat: adjusted.flat / total
    };
  }

  /**
   * Compute confidence score
   */
  computeConfidence(probs, features) {
    const spread = Math.abs(probs.up - probs.down);
    let confidence = spread * 100;
    
    if (features.pcrBand === 'STRONGLY_BULLISH' || features.pcrBand === 'STRONGLY_BEARISH') {
      confidence *= 1.2;
    }
    
    if (features.buildup === 'LONG_BUILDUP' || features.buildup === 'SHORT_BUILDUP') {
      confidence *= 1.15;
    }
    
    return Math.min(95, Math.max(20, confidence));
  }

  /**
   * Mock model prediction (placeholder for XGBoost integration)
   */
  predictWithModel(encodedFeatures) {
    return { up: 0.5, down: 0.4, flat: 0.1 };
  }

  /**
   * Record historical outcome for later training
   */
  recordOutcome(features, actualDirection) {
    this.historicalOutcomes.push({
      features,
      actual: actualDirection,
      timestamp: new Date().toISOString()
    });
    
    if (this.historicalOutcomes.length > 1000) {
      this.historicalOutcomes.shift();
    }
  }

  /**
   * Generate probability tables from historical outcomes
   */
  generateProbabilityTables() {
    if (this.historicalOutcomes.length < 50) {
      log.warn('Not enough historical outcomes to generate tables');
      return false;
    }

    const tables = {
      pcrBand: {},
      buildup: {},
      fiiBias: {},
      regime: {},
      combined: {}
    };

    const aggregate = (groupKey, outcomeKey) => {
      const groups = {};
      
      for (const record of this.historicalOutcomes) {
        const groupVal = record.features[groupKey];
        const outcome = record.actual;
        
        if (!groups[groupVal]) {
          groups[groupVal] = { up: 0, down: 0, flat: 0, total: 0 };
        }
        
        groups[groupVal][outcome]++;
        groups[groupVal].total++;
      }

      for (const [key, counts] of Object.entries(groups)) {
        tables[groupKey][key] = {
          up: counts.up / counts.total,
          down: counts.down / counts.total,
          flat: counts.flat / counts.total
        };
      }
    };

    aggregate('pcrBand', 'actual');
    aggregate('buildup', 'actual');
    aggregate('fiiBias', 'actual');
    aggregate('regime', 'actual');

    this.probabilityTables = tables;
    this.saveProbabilityTables();
    
    log.info('Generated new probability tables from historical data');
    return true;
  }

  /**
   * Save probability tables to file
   */
  saveProbabilityTables() {
    const tablePath = path.resolve('data/probability-tables.json');
    fs.writeFileSync(tablePath, JSON.stringify(this.probabilityTables, null, 2));
    log.info('Saved probability tables');
  }

  getFeatures() {
    return this.features;
  }

  getProbabilityTables() {
    return this.probabilityTables;
  }
}

export default ProbabilityEngine;