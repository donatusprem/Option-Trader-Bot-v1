/**
 * Train Probability Model
 * 
 * Uses ml-cart gradient boosting to train a probability classifier
 * that predicts directional probability (UP/DOWN) based on market features.
 * 
 * Run: node scripts/train-probability-model.js
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DecisionTreeClassifier } from 'ml-cart';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MODELS_DIR = path.resolve(__dirname, '../data_bank/models');
const DATA_DIR = path.resolve(__dirname, '../data_bank/historical');

class SimpleGBClassifier {
  constructor(options = {}) {
    this.nEstimators = options.nEstimators || 50;
    this.learningRate = options.learningRate || 0.1;
    this.maxDepth = options.maxDepth || 3;
    this.trees = [];
  }

  fit(X, y) {
    let predictions = new Array(X.length).fill(0.5);

    for (let i = 0; i < this.nEstimators; i++) {
      const gradients = y.map((label, idx) => label - predictions[idx]);
      
      const tree = new DecisionTreeClassifier({
        maxDepth: this.maxDepth,
      });
      
      try {
        const discreteLabels = gradients.map(g => g > 0 ? 1 : 0);
        tree.train(X, discreteLabels);
        this.trees.push(tree);
        
        const treePreds = tree.predict(X).map(p => p / this.nEstimators);
        predictions = predictions.map((pred, idx) => pred + this.learningRate * treePreds[idx]);
      } catch (e) {
        console.log(`Tree ${i} failed: ${e.message}`);
        break;
      }
    }
  }

  predictProba(X) {
    if (this.trees.length === 0) {
      return X.map(() => ({ up: 0.5, down: 0.5 }));
    }
    
    let predictions = new Array(X.length).fill(0);
    
    for (const tree of this.trees) {
      try {
        const treePreds = tree.predict(X);
        predictions = predictions.map((pred, idx) => pred + this.learningRate * treePreds[idx]);
      } catch (e) {}
    }
    
    return predictions.map(p => ({
      up: Math.max(0.1, Math.min(0.9, p)),
      down: Math.max(0.1, Math.min(0.9, 1 - p))
    }));
  }

  predict(X) {
    const probas = this.predictProba(X);
    return probas.map(p => p.up > 0.5 ? 1 : 0);
  }

  toJSON() {
    return {
      nEstimators: this.nEstimators,
      learningRate: this.learningRate,
      maxDepth: this.maxDepth,
      model: {
        trees: this.trees.map(t => {
          try { return t.export(); } catch { return null; }
        }).filter(t => t !== null)
      }
    };
  }
}

function generateTrainingData(candles, outcomes) {
  const features = [];
  const labels = [];
  
  const closes = candles.map(c => c.close);
  const highs = candles.map(c => c.high);
  const lows = candles.map(c => c.low);
  const volumes = candles.map(c => c.volume || 0);
  
  for (let i = 50; i < closes.length - 5; i++) {
    const window = candles.slice(i - 50, i);
    const nextReturns = closes.slice(i, i + 5);
    const nextReturn = (nextReturns[nextReturns.length - 1] - closes[i]) / closes[i];
    
    const windowCloses = window.map(c => c.close);
    const windowHighs = window.map(c => c.high);
    const windowLows = window.map(c => c.low);
    
    const sma20 = windowCloses.slice(-20).reduce((a, b) => a + b, 0) / 20;
    const sma50 = windowCloses.slice(-50).reduce((a, b) => a + b, 0) / 50;
    
    const recentReturns = windowCloses.slice(-5).map((c, idx) => 
      idx > 0 ? (c - windowCloses[idx - 1]) / windowCloses[idx - 1] : 0
    );
    
    const volatility = Math.sqrt(
      recentReturns.reduce((sum, r) => sum + Math.pow(r - (recentReturns.reduce((a, b) => a + b, 0) / recentReturns.length), 2), 0) / recentReturns.length
    ) * Math.sqrt(252);
    
    const adx = calculateADX(windowHighs, windowLows, windowCloses, 14);
    const atr = calculateATR(windowHighs, windowLows, windowCloses, 14);
    const ema20 = calculateEMA(windowCloses, 20);
    const emaSlope = (ema20 - calculateEMA(windowCloses, 50)) / calculateEMA(windowCloses, 50);
    
    const volumeSMA = volumes.slice(i - 50, i).slice(-20).reduce((a, b) => a + b, 0) / 20;
    const volumeRatio = volumes[i] / volumeSMA;
    
    const feature = [
      (closes[i] - sma20) / sma20 * 100,
      sma20 > sma50 ? 1 : 0,
      Math.abs(emaSlope) * 100,
      adx,
      volatility * 100,
      (volumes[i] - volumeSMA) / volumeSMA,
      Math.abs(closes[i] - sma20) / atr,
      recentReturns.reduce((a, b) => a + b, 0),
      recentReturns[recentReturns.length - 1] > 0 ? 1 : 0,
      window.length > 0 ? window[window.length - 1].close : 0
    ];
    
    const label = nextReturn > 0.005 ? 1 : 0;
    
    features.push(feature);
    labels.push(label);
  }
  
  const positiveIndices = labels.map((l, i) => l === 1 ? i : -1).filter(i => i >= 0);
  const negativeIndices = labels.map((l, i) => l === 0 ? i : -1).filter(i => i >= 0);
  
  const sampledNegatives = negativeIndices.sort(() => Math.random() - 0.5).slice(0, positiveIndices.length * 2);
  const balancedIndices = [...positiveIndices, ...sampledNegatives].sort((a, b) => a - b);
  
  const balancedFeatures = balancedIndices.map(i => features[i]);
  const balancedLabels = balancedIndices.map(i => labels[i]);
  
  return { X: balancedFeatures, y: balancedLabels };
}

function calculateADX(highs, lows, closes, period) {
  if (closes.length < period * 2) return 25;
  
  const plusDM = [], minusDM = [], tr = [];
  
  for (let i = 1; i < highs.length; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  
  const smoothTR = tr.slice(0, period).reduce((a, b) => a + b, 0);
  const smoothPlusDM = plusDM.slice(0, period).reduce((a, b) => a + b, 0);
  const smoothMinusDM = minusDM.slice(0, period).reduce((a, b) => a + b, 0);
  
  if (smoothTR === 0) return 25;
  
  const plusDI = (smoothPlusDM / smoothTR) * 100;
  const minusDI = (smoothMinusDM / smoothTR) * 100;
  
  const diSum = plusDI + minusDI;
  if (diSum === 0) return 25;
  
  const dx = Math.abs(plusDI - minusDI) / diSum * 100;
  return dx;
}

function calculateATR(highs, lows, closes, period) {
  if (closes.length < period) return 1;
  
  const tr = [];
  for (let i = 1; i < highs.length; i++) {
    tr.push(Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1])));
  }
  
  return tr.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function calculateEMA(closes, period) {
  if (closes.length < period) return closes[closes.length - 1];
  
  const multiplier = 2 / (period + 1);
  let ema = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  
  for (let i = period; i < closes.length; i++) {
    ema = (closes[i] - ema) * multiplier + ema;
  }
  
  return ema;
}

async function main() {
  console.log('\n=== Probability Model Training ===\n');
  
  if (!fs.existsSync(MODELS_DIR)) {
    fs.mkdirSync(MODELS_DIR, { recursive: true });
  }
  
  console.log('Loading historical data...');
  
  let allCandles = [];
  
  const nifty5mPath = path.join(DATA_DIR, 'nifty_5minute.json');
  if (fs.existsSync(nifty5mPath)) {
    const data = JSON.parse(fs.readFileSync(nifty5mPath, 'utf8'));
    allCandles = data.candles || [];
    console.log(`Loaded ${allCandles.length} candles from nifty_5minute.json`);
  } else {
    console.log('No 5-minute data found, checking minute data...');
    
    const niftyMinPath = path.join(DATA_DIR, 'nifty_minute.json');
    if (fs.existsSync(niftyMinPath)) {
      const data = JSON.parse(fs.readFileSync(niftyMinPath, 'utf8'));
      allCandles = data.candles || [];
      console.log(`Loaded ${allCandles.length} candles from nifty_minute.json`);
    }
  }
  
  if (allCandles.length < 100) {
    console.log('Insufficient historical data. Generating synthetic data...');
    allCandles = generateSyntheticData();
  }
  
  console.log('Generating training features...');
  const { X, y } = generateTrainingData(allCandles, []);
  
  console.log(`Training samples: ${X.length}`);
  console.log(`Positive (UP): ${y.filter(x => x === 1).length}`);
  console.log(`Negative (DOWN): ${y.filter(x => x === 0).length}`);
  
  const maxSamples = 2000;
  const sampleIdx = X.length > maxSamples 
    ? Array.from({length: maxSamples}, (_, i) => Math.floor(i * X.length / maxSamples))
    : X.map((_, i) => i);
  
  const XSample = sampleIdx.map(i => X[i]);
  const ySample = sampleIdx.map(i => y[i]);
  
  const splitIdx = Math.floor(XSample.length * 0.8);
  const XTrain = XSample.slice(0, splitIdx);
  const yTrain = ySample.slice(0, splitIdx);
  const XTest = XSample.slice(splitIdx);
  const yTest = ySample.slice(splitIdx);
  
  console.log('\nTraining model...');
  const model = new SimpleGBClassifier({
    nEstimators: 10,
    learningRate: 0.3,
    maxDepth: 3
  });
  
  model.fit(XTrain, yTrain);
  
  const trainPreds = model.predict(XTrain);
  const trainAcc = trainPreds.filter((p, i) => p === yTrain[i]).length / yTrain.length;
  
  const testPreds = model.predict(XTest);
  const testAcc = testPreds.filter((p, i) => p === yTest[i]).length / yTest.length;
  
  console.log(`\nTraining Accuracy: ${(trainAcc * 100).toFixed(1)}%`);
  console.log(`Test Accuracy: ${(testAcc * 100).toFixed(1)}%`);
  
  const modelPath = path.join(MODELS_DIR, 'probability-model.json');
  fs.writeFileSync(modelPath, JSON.stringify(model.toJSON(), null, 2));
  console.log(`\nModel saved to: ${modelPath}`);
  
  console.log('\n=== Training Complete ===\n');
}

function generateSyntheticData() {
  const candles = [];
  let price = 24000;
  const startDate = new Date('2024-01-01T00:00:00Z');
  
  for (let i = 0; i < 5000; i++) {
    const trend = Math.sin(i / 100) * 0.002;
    const volatility = 0.005 + Math.random() * 0.01;
    const change = trend + (Math.random() - 0.5) * volatility;
    
    price = price * (1 + change);
    const open = price * (1 - Math.random() * 0.002);
    const close = price;
    const high = Math.max(open, close) * (1 + Math.random() * 0.003);
    const low = Math.min(open, close) * (1 - Math.random() * 0.003);
    
    candles.push({
      date: new Date(startDate.getTime() + i * 300000).toISOString(),
      open, high, low, close,
      volume: 1000000 + Math.random() * 500000
    });
  }
  
  return candles;
}

main().catch(console.error);