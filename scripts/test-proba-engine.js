/**
 * Test script for Probability Engine
 * Run: node scripts/test-proba-engine.js
 */

import { ProbabilityEngine } from '../src/analytics/probability-engine.js';

const engine = new ProbabilityEngine();

const testCases = [
  {
    name: 'Bullish Setup - Strong PCR + Long Buildup + FII Buy',
    marketState: {
      spot: 24500,
      pcr: 1.35,
      oiChange: 500000,
      priceChange: 150,
      vix: 18.5,
      vixChange: -1.2,
      fiiData: { ratio: 0.65, net: 2500, bias: 'Strongly Bullish' },
      regime: 'TRENDING_UP',
      dayOfWeek: 2,
      timeToExpiry: 3,
      totalCallOI: 15000000,
      totalPutOI: 20000000,
      atmIV: 22,
      maxPain: 24400,
      spotChange1d: 0.8,
      spotChange3d: 2.1,
      spotChange5d: 3.2
    },
    confluence: { direction: 'BULLISH', score: 3 }
  },
  {
    name: 'Bearish Setup - Weak PCR + Short Buildup + FII Sell',
    marketState: {
      spot: 24200,
      pcr: 0.65,
      oiChange: -300000,
      priceChange: -200,
      vix: 21.5,
      vixChange: 2.5,
      fiiData: { ratio: 0.35, net: -1800, bias: 'Bearish' },
      regime: 'TRENDING_DOWN',
      dayOfWeek: 3,
      timeToExpiry: 2,
      totalCallOI: 18000000,
      totalPutOI: 12000000,
      atmIV: 28,
      maxPain: 24300,
      spotChange1d: -1.2,
      spotChange3d: -2.5,
      spotChange5d: -4.1
    },
    confluence: { direction: 'BEARISH', score: 2 }
  },
  {
    name: 'Neutral Setup - Range Bound Market',
    marketState: {
      spot: 24350,
      pcr: 0.95,
      oiChange: 50000,
      priceChange: 20,
      vix: 16.5,
      vixChange: 0.3,
      fiiData: { ratio: 0.50, net: 100, bias: 'Neutral' },
      regime: 'RANGE',
      dayOfWeek: 4,
      timeToExpiry: 4,
      totalCallOI: 16000000,
      totalPutOI: 15200000,
      atmIV: 18,
      maxPain: 24350,
      spotChange1d: 0.1,
      spotChange3d: 0.3,
      spotChange5d: 0.5
    },
    confluence: null
  }
];

console.log('\n=== Probability Engine Test ===\n');

for (const testCase of testCases) {
  console.log(`Test: ${testCase.name}`);
  console.log('-'.repeat(50));
  
  const result = engine.computeProbability(
    testCase.marketState,
    testCase.confluence
  );
  
  console.log(`Direction: ${result.direction}`);
  console.log(`Confidence: ${result.confidence.toFixed(1)}%`);
  console.log(`Probabilities:`);
  console.log(`  UP:   ${(result.probabilities.up * 100).toFixed(1)}%`);
  console.log(`  DOWN: ${(result.probabilities.down * 100).toFixed(1)}%`);
  console.log(`  FLAT: ${(result.probabilities.flat * 100).toFixed(1)}%`);
  console.log(`Key Features:`);
  console.log(`  PCR Band: ${result.features.pcrBand}`);
  console.log(`  Buildup:  ${result.features.buildup}`);
  console.log(`  FII Bias: ${result.features.fiiBias}`);
  console.log(`  Regime:   ${result.features.regime}`);
  console.log('');
}

console.log('=== Test Complete ===\n');