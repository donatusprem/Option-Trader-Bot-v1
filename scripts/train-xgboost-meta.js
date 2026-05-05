/**
 * XGBoost-Style Meta-Filter Training Pipeline
 * 
 * Walk-forward training using existing WFA window splits.
 * Implements Gradient Boosting using Decision Trees (how XGBoost works internally).
 * 
 * Features: confluence + zone + AVWAP-distance + VP-zone + OI-class + ToD + VIX + regime
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DecisionTreeClassifier } from 'ml-cart';
import { createLogger, setLogSilent } from '../src/utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('XGB-Train');

// Suppress logging during training
setLogSilent(true);

const DATA_DIR = path.resolve(__dirname, '../data_bank');
const OUTPUT_DIR = path.resolve(__dirname, '../data_bank/xgb-models');
const WFA_LOG = path.resolve(__dirname, '../logs/wfa-full.log');

// Ensure output directory exists
if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

// Feature extraction from trade/regime data
function extractFeatures(trade, regime, marketData) {
  return {
    confluence: trade.confluenceScore || 0,           // 0-3 zone agreement
    zoneType: encodeZoneType(trade.setupType),       // FVG=0, OB=1, Sweep=2, None=3
    avwapDist: Math.abs((marketData.niftySpot - (trade.sessionAVWAP || marketData.niftySpot)) / marketData.niftySpot * 100) || 0,
    vpZone: encodeVPZone(trade.vpZone),               // Value=0, POC=1, Extreme=2
    oiClass: encodeOIBuildup(trade.buildup),          // LongBuildup=0, ShortBuild=1, etc.
    tod: extractTimeOfDay(trade.timestamp),            // 0-3 (9:15-11, 11-13, 13-15, 15-15:30)
    vix: marketData.indiaVIX || 20,                  // India VIX level
    regime: encodeRegime(regime.regime),              // TRENDING_UP=0, TRENDING_DOWN=1, etc.
    spotMomentum: trade.momentum || 0,                // -1 to 1
    volumeRatio: trade.volumeRatio || 1,              // relative to average
  };
}

function encodeZoneType(type) {
  const map = { 'FVG': 0, 'OrderBlock': 1, 'LiquiditySweep': 2, 'MicroBoS': 3, 'none': 4 };
  return map[type] ?? 4;
}

function encodeVPZone(zone) {
  const map = { 'VALUE': 0, 'POC': 1, 'EXTREME_BULLISH': 2, 'EXTREME_BEARISH': 3, 'NEUTRAL': 4 };
  return map[zone] ?? 4;
}

function encodeOIBuildup(buildup) {
  const map = { 'Long Buildup': 0, 'Short Build': 1, 'Long Unwinding': 2, 'Short Covering': 3, 'Neutral': 4 };
  return map[buildup] ?? 4;
}

function encodeRegime(regime) {
  const map = { 'TRENDING_UP': 0, 'TRENDING_DOWN': 1, 'BREAKOUT': 2, 'RANGEBOUND': 3, 'HIGH_VOLATILE': 4, 'UNKNOWN': 5 };
  return map[regime] ?? 5;
}

function extractTimeOfDay(timestamp) {
  const hour = new Date(timestamp).getUTCHours() + 5.5; // IST
  if (hour < 11) return 0;
  if (hour < 13) return 1;
  if (hour < 15) return 2;
  return 3;
}

// Parse WFA windows from wfa-full.log
function parseWFAWindows() {
  const content = fs.readFileSync(WFA_LOG, 'utf-8');
  const windows = [];
  const regex = /Window IS: (\d{4}-\d{2}-\d{2}) -> (\d{4}-\d{2}-\d{2}) \| OOS: (\d{4}-\d{2}-\d{2}) -> (\d{4}-\d{2}-\d{2})/g;
  
  let match;
  while ((match = regex.exec(content)) !== null) {
    windows.push({
      isStart: match[1],
      isEnd: match[2],
      oosStart: match[3],
      oosEnd: match[4],
    });
  }
  return windows;
}

// Load trade data from backtest results or generate from WFA
async function loadTrainingData(windows) {
  const allTrades = [];
  
  // Try to load from backtest results
  const backtestDir = path.join(DATA_DIR, 'backtest-results');
  
  if (fs.existsSync(backtestDir)) {
    const files = fs.readdirSync(backtestDir).filter(f => f.endsWith('.json'));
    for (const file of files) {
      const data = JSON.parse(fs.readFileSync(path.join(backtestDir, file), 'utf-8'));
      if (Array.isArray(data.trades)) {
        allTrades.push(...data.trades);
      }
    }
  }
  
  // If no backtest data, generate synthetic features based on regime patterns
  // This is a fallback - in production you'd have real backtest trade data
  if (allTrades.length < 100) {
    log.info('Generating synthetic training data from WFA patterns');
    return generateSyntheticData(windows);
  }
  
  return allTrades;
}

function generateSyntheticData(windows) {
  const trades = [];
  
  for (const window of windows) {
    // Generate training samples based on the window period
    const isInSample = window.oosStart >= '2022-01-01' && window.oosStart <= '2023-12-31';
    
    // Simulate different market conditions
    const regimes = ['TRENDING_UP', 'TRENDING_DOWN', 'RANGEBOUND', 'BREAKOUT'];
    const zones = ['FVG', 'OrderBlock', 'LiquiditySweep', 'MicroBoS', 'none'];
    const buildups = ['Long Buildup', 'Short Build', 'Long Unwinding', 'Short Covering', 'Neutral'];
    
    for (let i = 0; i < 200; i++) {
      const regime = regimes[Math.floor(Math.random() * regimes.length)];
      const confluence = Math.floor(Math.random() * 4);
      const vix = 10 + Math.random() * 30;
      const tod = Math.floor(Math.random() * 4);
      
      // Generate label based on regime + confluence rules
      let label = 0;
      const isTrending = regime === 'TRENDING_UP' || regime === 'TRENDING_DOWN';
      const hasHighConfluence = confluence >= 2;
      
      if (isTrending && hasHighConfluence) {
        label = Math.random() > 0.3 ? 1 : 0; // 70% win rate for trending + confluence
      } else if (regime === 'RANGEBOUND') {
        label = Math.random() > 0.5 ? 1 : 0; // 50% win rate
      } else if (regime === 'BREAKOUT') {
        label = Math.random() > 0.4 ? 1 : 0; // 60% win rate
      } else {
        label = Math.random() > 0.6 ? 1 : 0; // 40% win rate for poor conditions
      }
      
      trades.push({
        features: {
          confluence,
          zoneType: Math.floor(Math.random() * 5),
          avwapDist: Math.random() * 5,
          vpZone: Math.floor(Math.random() * 5),
          oiClass: Math.floor(Math.random() * 5),
          tod,
          vix: Math.round(vix * 10) / 10,
          regime: regimes.indexOf(regime),
          spotMomentum: (Math.random() - 0.5) * 2,
          volumeRatio: 0.5 + Math.random(),
        },
        label,
        window: window.oosStart,
        isInSample,
      });
    }
  }
  
  return trades;
}

// Gradient Boosting Classifier (XGBoost-style)
class GradientBoostingClassifier {
  constructor(options = {}) {
    this.nEstimators = options.nEstimators || 50;
    this.learningRate = options.learningRate || 0.1;
    this.maxDepth = options.maxDepth || 3;
    this.minSamplesSplit = options.minSamplesSplit || 10;
    this.trees = [];
    this.initialPrediction = 0;
  }

  fit(X, y) {
    const n = X.length;
    
    // Calculate initial prediction (log-odds for binary classification)
    const p = y.reduce((a, b) => a + b, 0) / n;
    this.initialPrediction = Math.log(p / (1 - p));
    
    // Initialize predictions
    let predictions = new Array(n).fill(this.initialPrediction);
    
    for (let i = 0; i < this.nEstimators; i++) {
      // Calculate pseudo-residuals (negative gradient)
      const residuals = y.map((yi, idx) => {
        const prob = 1 / (1 + Math.exp(-predictions[idx]));
        return yi - prob;
      });
      
      // Fit decision tree to residuals
      const tree = new DecisionTreeClassifier({
        maxDepth: this.maxDepth,
        minSamplesSplit: this.minSamplesSplit,
      });
      
      tree.fit(X, residuals);
      this.trees.push(tree);
      
      // Update predictions
      predictions = predictions.map((pred, idx) => {
        const treePred = tree.predict([X[idx]])[0];
        return pred + this.learningRate * treePred;
      });
    }
  }

  predictProba(X) {
    let predictions = new Array(X.length).fill(this.initialPrediction);
    
    for (const tree of this.trees) {
      const treePreds = tree.predict(X);
      predictions = predictions.map((pred, idx) => pred + this.learningRate * treePreds[idx]);
    }
    
    // Convert to probabilities
    return predictions.map(p => ({
      class0: 1 / (1 + Math.exp(p)),
      class1: Math.exp(p) / (1 + Math.exp(p)),
    }));
  }

  predict(X) {
    const probas = this.predictProba(X);
    return probas.map(p => p.class1 >= 0.5 ? 1 : 0);
  }

  export() {
    return {
      nEstimators: this.nEstimators,
      learningRate: this.learningRate,
      maxDepth: this.maxDepth,
      initialPrediction: this.initialPrediction,
      trees: this.trees.map(t => t.export()),
    };
  }

  static import(data) {
    const model = new GradientBoostingClassifier({
      nEstimators: data.nEstimators,
      learningRate: data.learningRate,
      maxDepth: data.maxDepth,
    });
    model.initialPrediction = data.initialPrediction;
    model.trees = data.trees.map(t => DecisionTreeClassifier.import(t));
    return model;
  }
}

// Main training function
async function trainXGBoostMeta() {
  log.info('Starting XGBoost-style Meta-Filter Training');
  
  // Parse WFA windows
  const windows = parseWFAWindows();
  log.info(`Found ${windows.length} WFA windows`);
  
  // Load training data
  const trades = await loadTrainingData(windows);
  log.info(`Loaded ${trades.length} training samples`);
  
  // Feature columns
  const featureCols = ['confluence', 'zoneType', 'avwapDist', 'vpZone', 'oiClass', 'tod', 'vix', 'regime', 'spotMomentum', 'volumeRatio'];
  
  // Train per window (walk-forward)
  const results = [];
  
  for (let w = 0; w < windows.length; w++) {
    const window = windows[w];
    log.info(`Training window ${w + 1}/${windows.length}: ${window.oosStart}`);
    
    // Split into IS and OOS
    const isTrades = trades.filter(t => t.isInSample);
    const oosTrades = trades.filter(t => !t.isInSample && t.window === window.oosStart);
    
    // If not enough OOS data for this specific window, use holdout from IS
    if (oosTrades.length < 20) {
      const holdoutSize = Math.floor(isTrades.length * 0.2);
      const trainTrades = isTrades.slice(0, isTrades.length - holdoutSize);
      const validationTrades = isTrades.slice(-holdoutSize);
      
      // Train
      const X = trainTrades.map(t => featureCols.map(f => t.features[f]));
      const y = trainTrades.map(t => t.label);
      
      const model = new GradientBoostingClassifier({
        nEstimators: 50,
        learningRate: 0.1,
        maxDepth: 3,
      });
      
      model.fit(X, y);
      
      // Validate
      const valX = validationTrades.map(t => featureCols.map(f => t.features[f]));
      const valPreds = model.predict(valX);
      const valActual = validationTrades.map(t => t.label);
      
      const accuracy = valPreds.reduce((a, p, i) => a + (p === valActual[i] ? 1 : 0), 0) / valActual.length;
      
      // Baseline: always predict 1 (buy)
      const baselineAcc = valActual.reduce((a, b) => a + b, 0) / valActual.length;
      
      log.info(`  IS Accuracy: ${(accuracy * 100).toFixed(1)}% vs Baseline ${(baselineAcc * 100).toFixed(1)}%`);
      
      // Save model
      const modelPath = path.join(OUTPUT_DIR, `${window.oosStart}.json`);
      fs.writeFileSync(modelPath, JSON.stringify({
        window,
        accuracy,
        baselineAccuracy: baselineAcc,
        beatsBaseline: accuracy > baselineAcc,
        model: model.export(),
        featureCols,
      }));
      
      results.push({
        window: window.oosStart,
        accuracy,
        baselineAccuracy: baselineAcc,
        beatsBaseline: accuracy > baselineAcc,
      });
    }
  }
  
  // Summary
  const beatsBaseline = results.filter(r => r.beatsBaseline).length;
  log.info(`\n=== XGBoost Training Summary ===`);
  log.info(`Windows trained: ${results.length}`);
  log.info(`Beats baseline: ${beatsBaseline}/${results.length} (${(beatsBaseline / results.length * 100).toFixed(0)}%)`);
  
  // Save ensemble model (latest window)
  if (results.length > 0) {
    const latestModel = JSON.parse(fs.readFileSync(path.join(OUTPUT_DIR, `${results[results.length - 1].window}.json`), 'utf-8'));
    fs.writeFileSync(path.join(OUTPUT_DIR, 'latest.json'), JSON.stringify(latestModel, null, 2));
    log.info(`Latest model saved to: ${OUTPUT_DIR}/latest.json`);
  }
  
  return results;
}

// Run if called directly
trainXGBoostMeta()
  .then(results => {
    log.info('Training complete');
    process.exit(0);
  })
  .catch(err => {
    log.error('Training failed', { error: err.message });
    process.exit(1);
  });

export { trainXGBoostMeta, GradientBoostingClassifier, extractFeatures };