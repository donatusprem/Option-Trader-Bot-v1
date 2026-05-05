/**
 * Test regime detector with real historical data
 * Run: node scripts/test-regime-real.js
 */

import { RegimeDetectorV2 } from '../src/analytics/regime-detector-v2.js';
import { readFileSync } from 'fs';

const detector = new RegimeDetectorV2();

console.log('\n=== Regime Detector V2 - Real Data Test ===\n');

const dataPath = 'data_bank/historical/nifty_5minute.json';
try {
  const data = JSON.parse(readFileSync(dataPath, 'utf8'));
  const candles = data.candles.slice(-200);
  
  console.log(`Testing with ${candles.length} real 5-minute candles`);
  console.log(`Date range: ${candles[0].date} to ${candles[candles.length-1].date}`);
  console.log('-'.repeat(50));
  
  const result = detector.detect(candles, 18.5, 1.05);
  
  console.log(`Detected Regime: ${result.regime}`);
  console.log(`Confidence: ${result.confidence}%`);
  console.log(`\nHMM Probabilities:`);
  console.log(`  TRENDING_UP:  ${(result.hmm.probabilities.TRENDING_UP * 100).toFixed(1)}%`);
  console.log(`  TRENDING_DOWN: ${(result.hmm.probabilities.TRENDING_DOWN * 100).toFixed(1)}%`);
  console.log(`  RANGE:        ${(result.hmm.probabilities.RANGE * 100).toFixed(1)}%`);
  console.log(`\nRule-based Analysis:`);
  console.log(`  ADX: ${result.rules.features?.adx?.toFixed(1)}`);
  console.log(`  ATR Ratio: ${result.rules.features?.atrRatio?.toFixed(2)}`);
  console.log(`  EMA Slope: ${result.rules.features?.emaSlope?.toFixed(4)}`);
  console.log(`  BB Width: ${result.rules.features?.bbWidth?.toFixed(2)}%`);
  console.log(`  VIX: ${result.rules.features?.vix}`);
  console.log(`\nStrategy Permissions:`);
  for (const [strat, allowed] of Object.entries(result.permissions)) {
    console.log(`  ${strat}: ${allowed ? '✅' : '❌'}`);
  }
  console.log(`\nTrade Allowed: ${result.permissions.momentum || result.permissions.meanReversion || result.permissions.scalping ? '✅ YES' : '❌ NO'}`);
  
} catch (e) {
  console.log('Error loading data:', e.message);
  console.log('Running with sample data...');
  
  const sampleCandles = [];
  let price = 24000;
  for (let i = 0; i < 150; i++) {
    price = price * (1 + (Math.random() - 0.48) * 0.01);
    sampleCandles.push({
      date: new Date().toISOString(),
      open: price - 20,
      high: price + 20,
      low: price - 30,
      close: price,
      volume: 1000000
    });
  }
  
  const result = detector.detect(sampleCandles, 20, 1.1);
  console.log(`Detected: ${result.regime} (${result.confidence}%)`);
}

console.log('\n=== Test Complete ===\n');