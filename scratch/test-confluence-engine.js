/**
 * Smoke Test: Confluence Engine v3
 * 
 * Verifies the interaction between ContextEngine, ConfluenceDetector,
 * and SetupDetectorV3 on a small set of mock data.
 */

import { ContextEngine } from '../src/analytics/context-engine.js';
import { ConfluenceDetector } from '../src/analytics/confluence-detector.js';
import { SetupDetectorV3 } from '../src/analytics/setup-detector-v3.js';

async function runTest() {
  console.log('🚀 Starting Confluence Engine Smoke Test...');

  const context = new ContextEngine();
  const detector = new ConfluenceDetector();
  const setupDetector = new SetupDetectorV3();

  // 1. Mock Candles (Nifty-like behavior)
  const basePrice = 24000;
  const candles = [];
  
  // Create 45 mins of data to settle OR
  for (let i = 0; i < 45; i++) {
    const ts = new Date('2026-05-01T03:45:00Z'); // 09:15 IST
    ts.setMinutes(ts.getMinutes() + i);
    
    candles.push({
      date: ts,
      open: basePrice + i * 5,
      high: basePrice + i * 5 + 10,
      low: basePrice + i * 5 - 10,
      close: basePrice + i * 5 + 2,
      volume: 1000 + i * 100
    });
  }

  // 2. Mock Structure Analysis
  const structure = {
    htf: {
      bias: 'BULL',
      lastBoS: { level: 23950, type: 'BULL' }
    },
    mtf: {
      orderBlocks: [
        { high: 24110, low: 24090, type: 'BULL' }
      ],
      fvgs: [
        { high: 24050, low: 24030, type: 'BULL' }
      ]
    },
    ltf: {
      trigger: { type: 'ENGULFING_BULL', direction: 'BUY_CALL', invalidation: 24050 }
    }
  };

  // 3. Process Candles
  let lastSnapshot = null;
  for (const c of candles) {
    lastSnapshot = context.update(c, { indiaVIX: 15.5 });
  }

  console.log('✅ ContextEngine Update Complete.');
  
  // 4. Run Confluence Detection
  const zones = detector.detect(lastSnapshot, structure);

  console.log('\n--- Confluence Zones Detected ---');
  zones.forEach((z, i) => {
    console.log(`Zone ${i + 1}: ₹${z.priceLow.toFixed(0)} - ₹${z.priceHigh.toFixed(0)} | Score: ${z.score.toFixed(1)} | Dir: ${z.direction}`);
    console.log(`  Contributors: ${z.contributors.map(c => `${c.type}(${c.name || ''})`).join(', ')}`);
  });

  // 5. Detect Setup
  // Last candle close is 24000 + 44*5 + 2 = 24222
  // Let's adjust one zone to be near the last candle for detection
  const currentSpot = candles[candles.length - 1].close;
  zones[0].priceLow = currentSpot - 50;
  zones[0].priceHigh = currentSpot + 50;

  const setup = setupDetector.detect({
    view: { 
      m1: [candles[candles.length - 1]],
      m5: candles.slice(-5) 
    },
    zones,
    structure
  });

  if (setup && setup.setup) {
    console.log('\n🔥 SETUP DETECTED!');
    console.log(`  Name: ${setup.setup}`);
    console.log(`  Entry: ${setup.entryPrice}`);
    console.log(`  SL: ${setup.stopLoss.toFixed(0)}`);
    console.log(`  Target: ${setup.target.toFixed(0)}`);
    console.log('✅ Smoke Test PASSED.');
  } else {
    console.log('\n❌ Smoke Test FAILED: No setup detected.', setup?.reason);
  }
}

runTest().catch(err => {
  console.error('Test failed', err);
});
