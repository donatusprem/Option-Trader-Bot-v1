/**
 * Train Sequential Model
 * Run: node scripts/train-sequential-model.js
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SequentialModel } from '../src/analytics/sequential-model.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data_bank/historical');

async function main() {
  console.log('\n=== Sequential Model Training ===\n');

  console.log('Loading historical data...');
  
  let candles = [];
  const nifty5mPath = path.join(DATA_DIR, 'nifty_5minute.json');
  
  if (fs.existsSync(nifty5mPath)) {
    const data = JSON.parse(fs.readFileSync(nifty5mPath, 'utf8'));
    candles = data.candles || [];
    console.log(`Loaded ${candles.length} candles`);
  } else {
    console.log('No data found');
    return;
  }

  const model = new SequentialModel({ windowSize: 10, nEstimators: 15 });
  
  const X = [];
  const y = [];
  
  console.log('Generating sequential features...');
  
  for (let i = 30; i < candles.length - 10; i += 10) {
    const window = candles.slice(i - 30, i);
    const features = model.extractSequentialFeatures(window, 18, 1.0);
    
    if (!features) continue;
    
    const futureWindow = candles.slice(i, i + 10);
    const futureReturn = (futureWindow[futureWindow.length - 1].close - window[window.length - 1].close) / 
                        window[window.length - 1].close;
    
    X.push(features);
    y.push(futureReturn);
  }

  console.log(`Generated ${X.length} samples`);
  
  const positiveCount = y.filter(x => x > 0.003).length;
  const negativeCount = y.filter(x => x < -0.003).length;
  console.log(`Positive (UP): ${positiveCount}, Negative (DOWN): ${negativeCount}`);

  const maxSamples = 3000;
  const sampleSize = Math.min(X.length, maxSamples);
  const sampleStep = Math.floor(X.length / sampleSize);
  
  const sampledX = [];
  const sampledY = [];
  
  for (let i = 0; i < X.length; i += sampleStep) {
    if (sampledX.length >= maxSamples) break;
    sampledX.push(X[i]);
    sampledY.push(y[i]);
  }

  console.log(`Training on ${sampledX.length} samples...`);
  
  model.train(sampledX, sampledY);

  const trainPreds = sampledX.map((f, i) => model.predict(f));
  const trainCorrect = trainPreds.filter((p, i) => 
    (p === 'UP' && sampledY[i] > 0) || (p === 'DOWN' && sampledY[i] < 0)
  ).length;
  
  const trainAcc = trainCorrect / trainPreds.length;
  console.log(`Training Accuracy: ${(trainAcc * 100).toFixed(1)}%`);
  
  console.log('\n=== Training Complete ===\n');
}

main().catch(console.error);