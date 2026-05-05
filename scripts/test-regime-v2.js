/**
 * Test script for Regime Detector V2
 * Run: node scripts/test-regime-v2.js
 */

import { RegimeDetectorV2, STRATEGY_PERMISSIONS } from '../src/analytics/regime-detector-v2.js';

const detector = new RegimeDetectorV2();

function generateSyntheticCandles(regime, count = 100) {
  const candles = [];
  let price = 24000;
  let trend = regime === 'TRENDING_UP' ? 0.003 : 
              regime === 'TRENDING_DOWN' ? -0.003 : 
              regime === 'BREAKOUT' ? 0.005 : 0;
  
  for (let i = 0; i < count; i++) {
    const volatility = regime === 'VOLATILE' ? 0.02 : 
                      regime === 'RANGE' ? 0.003 : 
                      regime === 'BREAKOUT' ? 0.012 : 0.008;
    
    let change = trend + (Math.random() - 0.5) * volatility;
    
    if (regime === 'BREAKOUT' && i > 70) {
      change = 0.008 + Math.random() * 0.005;
    }
    
    price = price * (1 + change);
    
    candles.push({
      date: new Date(Date.now() - (count - i) * 60000).toISOString(),
      open: price * (1 - Math.random() * 0.002),
      high: price * (1 + Math.random() * 0.005),
      low: price * (1 - Math.random() * 0.005),
      close: price,
      volume: 1000000 + Math.random() * 500000
    });
  }
  
  return candles;
}

console.log('\n=== Regime Detector V2 Test ===\n');

const testRegimes = ['TRENDING_UP', 'TRENDING_DOWN', 'RANGE', 'VOLATILE', 'BREAKOUT'];

for (const regime of testRegimes) {
  console.log(`Testing: ${regime}`);
  console.log('-'.repeat(40));
  
  const candles = generateSyntheticCandles(regime, 120);
  const vix = regime === 'VOLATILE' ? 30 : 
              regime === 'TRENDING_UP' ? 15 : 
              regime === 'RANGE' ? 17 : 19;
  const pcr = regime === 'TRENDING_UP' ? 1.35 : 
              regime === 'TRENDING_DOWN' ? 0.65 : 
              regime === 'BREAKOUT' ? 1.2 : 1.0;
  
  const result = detector.detect(candles, vix, pcr);
  
  console.log(`Detected:   ${result.regime}`);
  console.log(`Confidence: ${result.confidence}%`);
  console.log(`HMM Probs:  UP:${(result.hmm.probabilities.TRENDING_UP*100).toFixed(0)}% ` +
              `DOWN:${(result.hmm.probabilities.TRENDING_DOWN*100).toFixed(0)}% ` +
              `RANGE:${(result.hmm.probabilities.RANGE*100).toFixed(0)}%`);
  console.log(`Strategy Permissions:`);
  for (const [strategy, allowed] of Object.entries(result.permissions)) {
    console.log(`  ${strategy}: ${allowed ? '✅' : '❌'}`);
  }
  console.log('');
}

console.log('Trade Permission Check:');
console.log('-'.repeat(40));
const permissions = detector.getTradePermissions();
console.log(`Current Regime: ${permissions.regime}`);
console.log(`Can Trade: ${permissions.canTrade ? '✅ YES' : '❌ NO'}`);
console.log('');

console.log('=== Test Complete ===\n');