import test from 'node:test';
import assert from 'node:assert/strict';
import { findFVGs, findOrderBlocks, findLiquiditySweeps } from '../src/analytics/structure-detector.js';
import { SetupDetector } from '../src/analytics/setup-detector.js';
import { SMCEngine } from '../src/indicators/smc.js';
import { SMCEngineIncremental } from '../src/indicators/smc-incremental.js';

// Helper to create a base set of candles with a stable ATR
function makeStableCandles(count = 50, basePrice = 100) {
  const candles = [];
  for (let i = 0; i < count; i++) {
    candles.push({
      date: new Date(Date.UTC(2026, 4, 27, 9, 15 + i)),
      open: basePrice,
      high: basePrice + 1,
      low: basePrice - 1,
      close: basePrice,
      volume: 1000
    });
  }
  return candles;
}

test('SMC Upgrade 1: FVG Consequent Encroachment (50% midpoint close-past)', () => {
  const candles = makeStableCandles(45, 100);
  
  // Force a bullish FVG: C41 high < C43 low (indices 40, 41, 42)
  // C41 high is 99 (indices are 0-based, so candles[40] = C41)
  // C42 is large displacement (candles[41]: open=98, close=110, high=111, low=97)
  // C43 is strong follow-through (candles[42]: open=110, close=115, high=116, low=112)
  // Gap is C43.low (112) - C41.high (99) = 13 points. Midpoint = (112 + 99) / 2 = 105.5
  candles[40] = { date: new Date(Date.UTC(2026, 4, 27, 9, 55)), open: 98, high: 99, low: 97, close: 98, volume: 1000 };
  candles[41] = { date: new Date(Date.UTC(2026, 4, 27, 9, 56)), open: 98, high: 111, low: 97, close: 110, volume: 3000 };
  candles[42] = { date: new Date(Date.UTC(2026, 4, 27, 9, 57)), open: 110, high: 116, low: 112, close: 115, volume: 2000 };

  const baseSlice = candles.slice(0, 43); // exactly indices 0 to 42

  // Test Case A: Next candle wicks below midpoint (105.5) but closes above (106)
  const tempCandles1 = [...baseSlice];
  tempCandles1.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 58)),
    open: 115,
    high: 116,
    low: 104,
    close: 106,
    volume: 1000
  });

  const fvgsActive = findFVGs(tempCandles1, 30);
  assert.equal(fvgsActive.length, 1, 'FVG should remain active because candle closed above 50% midpoint (105.5)');
  assert.equal(fvgsActive[0].type, 'BULL');

  // Test Case B: Next candle closes below midpoint (105)
  const tempCandles2 = [...baseSlice];
  tempCandles2.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 58)),
    open: 115,
    high: 116,
    low: 104,
    close: 105,
    volume: 1000
  });

  const fvgsMitigated = findFVGs(tempCandles2, 30);
  assert.equal(fvgsMitigated.length, 0, 'FVG should be mitigated because candle closed below 50% midpoint (105.5)');
});

test('SMC Upgrade 2: Volume-Confirmed Liquidity Sweeps', () => {
  // Create 30 candles with 1000 average volume
  const candles = makeStableCandles(30, 100);
  // Swing low at candle index 15 is low=90 (Open=92, close=92, high=93, low=90)
  candles[15] = { date: new Date(Date.UTC(2026, 4, 27, 9, 30)), open: 92, high: 93, low: 90, close: 92, volume: 1000 };

  // Test Case A: Last candle wicks below 90 but volume is low (1000 volume, avg is ~1000. 1000 < 1.5 * 1000)
  const tempCandlesLowVol = [...candles];
  tempCandlesLowVol.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 46)),
    open: 92,
    high: 93,
    low: 88,
    close: 91,
    volume: 1000
  });

  const sweepsLowVol = findLiquiditySweeps(tempCandlesLowVol, 15);
  assert.equal(sweepsLowVol.length, 0, 'Sweep should be rejected due to low volume');

  // Test Case B: Last candle wicks below 90 and volume is high (2000 volume. 2000 >= 1.5 * 1000)
  const tempCandlesHighVol = [...candles];
  tempCandlesHighVol.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 46)),
    open: 92,
    high: 93,
    low: 88,
    close: 91,
    volume: 2000
  });

  const sweepsHighVol = findLiquiditySweeps(tempCandlesHighVol, 15);
  assert.equal(sweepsHighVol.length, 1, 'Sweep should be confirmed due to high volume (2x average)');
  assert.equal(sweepsHighVol[0].type, 'BULL');
  assert.equal(sweepsHighVol[0].sweptLevel, 90);
});

test('SMC Upgrade 3: Breaker Block Transformation & Mitigation', () => {
  const candles = makeStableCandles(45, 100);
  
  // Set candidate bullish OB at index 35 (candles[35]): down candle
  candles[35] = { date: new Date(Date.UTC(2026, 4, 27, 9, 50)), open: 100, high: 101, low: 94, close: 95, volume: 1000 };
  // Next 3 candles rally strongly (impulsive moves to establish OB)
  candles[36] = { date: new Date(Date.UTC(2026, 4, 27, 9, 51)), open: 95, high: 103, low: 94, close: 102, volume: 3000 };
  candles[37] = { date: new Date(Date.UTC(2026, 4, 27, 9, 52)), open: 102, high: 111, low: 101, close: 110, volume: 3000 };
  candles[38] = { date: new Date(Date.UTC(2026, 4, 27, 9, 53)), open: 110, high: 118, low: 109, close: 117, volume: 3000 };

  // Prior to breaking, OB is active. Slice up to 40 to allow sliding loop to execute for i = 36.
  const baseSlice = candles.slice(0, 40);
  const obActive = findOrderBlocks(baseSlice, 15);
  assert.equal(obActive.orderBlocks.length, 1);
  assert.equal(obActive.orderBlocks[0].type, 'BULL');
  assert.equal(obActive.breakerBlocks.length, 0);

  // Now, next candle breaks the OB low (94) -> low=92, close=93, high=96, open=95 (compact to avoid inflating ATR)
  const brokenCandles = candles.slice(0, 39);
  brokenCandles.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 54)),
    open: 95,
    high: 96,
    low: 92,
    close: 93,
    volume: 1000
  });

  const obFlipped = findOrderBlocks(brokenCandles, 15);
  assert.equal(obFlipped.orderBlocks.length, 0, 'OB should no longer be active');
  assert.equal(obFlipped.breakerBlocks.length, 1, 'OB should have flipped to a Breaker Block');
  assert.equal(obFlipped.breakerBlocks[0].type, 'BEAR', 'Bullish OB should flip to a BEARISH Breaker Block');
  assert.equal(obFlipped.breakerBlocks[0].high, 101);
  assert.equal(obFlipped.breakerBlocks[0].low, 94);

  // Check breaker mitigation: Bearish breaker is mitigated when a subsequent candle high exceeds breaker.high (101)
  const mitigatedCandles = [...brokenCandles];
  mitigatedCandles.push({
    date: new Date(Date.UTC(2026, 4, 27, 9, 55)),
    open: 93,
    high: 102, // 102 > 101
    low: 92,
    close: 100,
    volume: 1000
  });

  const obMitigated = findOrderBlocks(mitigatedCandles, 15);
  assert.equal(obMitigated.breakerBlocks.length, 0, 'Breaker should be mitigated');
});

test('SMC Upgrade 4: BREAKER_RECLAIM Setup Detection', () => {
  const m1 = [
    { date: new Date(Date.UTC(2026, 4, 27, 10, 0)), open: 95, high: 96, low: 94, close: 95, volume: 1000 },
    { date: new Date(Date.UTC(2026, 4, 27, 10, 1)), open: 95, high: 97, low: 94, close: 96, volume: 1000 }
  ];
  const m5 = [
    { date: new Date(Date.UTC(2026, 4, 27, 9, 55)), open: 95, high: 97, low: 94, close: 95, volume: 1000 },
    { date: new Date(Date.UTC(2026, 4, 27, 10, 0)), open: 95, high: 97, low: 94, close: 96, volume: 1000 }
  ];
  const m15 = [
    { date: new Date(Date.UTC(2026, 4, 27, 9, 45)), open: 95, high: 97, low: 94, close: 95, volume: 1000 },
    { date: new Date(Date.UTC(2026, 4, 27, 10, 0)), open: 95, high: 97, low: 94, close: 96, volume: 1000 }
  ];

  const view = { m1, m5, m15 };
  
  // Set up structure with bullish bias and a bullish breaker zone (type 'BULL' in structure-detector)
  const structure = {
    htf: {
      bias: 'BULL',
      structure: 'TREND_UP',
      lastSwingHigh: 110,
      lastSwingLow: 80,
      nextOpposingHigh: 120,
      nextOpposingLow: 70
    },
    mtf: {
      fvgs: [],
      orderBlocks: [],
      breakerBlocks: [
        { type: 'BULL', low: 90, high: 100, kind: 'BREAKER', age: 1 }
      ],
      sweeps: []
    },
    ltf: {
      trigger: {
        type: 'BULL_ENGULF',
        direction: 'BUY_CALL',
        triggerPrice: 96,
        invalidation: null // Set invalidation to null so it does not override structural SL
      }
    }
  };

  const setupDetector = new SetupDetector();
  const setup = setupDetector.detect({
    view,
    structure,
    preMarket: { fii_sentiment: 'Positive' },
    strategyParams: { mtfStrictness: 0.5, requireLtfTrigger: true }
  });

  assert.ok(setup, 'Setup should be detected');
  assert.equal(setup.setup, 'BREAKER_RECLAIM', 'Setup should be classified as BREAKER_RECLAIM');
  assert.equal(setup.direction, 'BUY_CALL');
  assert.equal(setup.stopLoss, 90 - 96 * 0.001 * 0.5, 'Stop loss should be anchored to breaker zone low with buffer');
});

test('SMC Stateful Fixes: SMCEngineIncremental alignment, sweeps reset, same-candle breaker mitigation', () => {
  // Test 1: OB scanning deficit fix verification
  const candles1 = makeStableCandles(30, 100);
  
  // Set up a Bullish FVG at the end (indices 23, 24, 25)
  // c1 is candles1[23], c2 is candles1[24], c3 is candles1[25]
  candles1[23] = { date: new Date(Date.UTC(2026, 4, 27, 9, 38)), open: 98, high: 99, low: 97, close: 98, volume: 1000 };
  candles1[24] = { date: new Date(Date.UTC(2026, 4, 27, 9, 39)), open: 98, high: 111, low: 97, close: 110, volume: 3000 };
  candles1[25] = { date: new Date(Date.UTC(2026, 4, 27, 9, 40)), open: 110, high: 116, low: 112, close: 115, volume: 2000 };

  // Make c1 (candles1[23]) an UP candle close (so immediate prior candle is NOT a down candle)
  // Let's place the down candle (OB) 3 bars back at candles1[20]
  candles1[20] = { date: new Date(Date.UTC(2026, 4, 27, 9, 35)), open: 100, high: 101, low: 95, close: 96, volume: 1000 }; // Down candle (OB candidate)
  candles1[21] = { date: new Date(Date.UTC(2026, 4, 27, 9, 36)), open: 96, high: 98, low: 95, close: 97, volume: 1000 }; // Up candle
  candles1[22] = { date: new Date(Date.UTC(2026, 4, 27, 9, 37)), open: 97, high: 99, low: 96, close: 98, volume: 1000 }; // Up candle

  // Run both engines on these candles
  const batchEngine = new SMCEngine({ swingLength: 1, fvgMinSize: 5 });
  const batchState = batchEngine.update(candles1.slice(0, 26));

  const incEngine = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
  let incState;
  for (let j = 0; j <= 25; j++) {
    incState = incEngine.addCandle(candles1[j]);
  }

  // Ensure that both engines found the Bullish OB at candle index 20
  assert.equal(batchState.orderBlocks.bullish.length, 1, 'Batch engine should find Bullish OB');
  assert.equal(incState.orderBlocks.bullish.length, 1, 'Incremental engine should find Bullish OB');
  assert.equal(incState.orderBlocks.bullish[0].top, 101);
  assert.equal(incState.orderBlocks.bullish[0].bottom, 95);

  // Test 2: Sweeps Reset (lingering sweeps fix) verification
  const candles2 = makeStableCandles(30, 100);
  // Set up a swing low at candles2[20]
  candles2[20] = { date: new Date(Date.UTC(2026, 4, 27, 9, 35)), open: 92, high: 92, low: 90, close: 92, volume: 1000 };
  
  const incEngine2 = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
  for (let j = 0; j <= 22; j++) {
    incEngine2.addCandle(candles2[j]);
  }

  // Let's trigger a high volume sweep on candles2[23] (which wicks below swing low price=90)
  const sweepCandle = {
    date: new Date(Date.UTC(2026, 4, 27, 9, 38)),
    open: 92,
    high: 93,
    low: 88,
    close: 91,
    volume: 5000 // Very high volume sweep
  };
  incEngine2.addCandle(sweepCandle);
  assert.equal(incEngine2.sweeps.length, 1, 'Sweep should be active on high volume candle');

  // Now add a low-volume non-sweep candle
  const normalCandle = {
    date: new Date(Date.UTC(2026, 4, 27, 9, 39)),
    open: 91,
    high: 92,
    low: 91,
    close: 92,
    volume: 500 // Low volume
  };
  incEngine2.addCandle(normalCandle);
  assert.equal(incEngine2.sweeps.length, 0, 'Sweeps should be cleared on the next candle');

  // Test 3: Same-candle breaker block mitigation gate
  const candles3 = makeStableCandles(30, 100);
  
  // Set up a Bullish FVG at the end (indices 23, 24, 25)
  candles3[23] = { date: new Date(Date.UTC(2026, 4, 27, 9, 38)), open: 98, high: 99, low: 97, close: 98, volume: 1000 };
  candles3[24] = { date: new Date(Date.UTC(2026, 4, 27, 9, 39)), open: 98, high: 111, low: 97, close: 110, volume: 3000 };
  candles3[25] = { date: new Date(Date.UTC(2026, 4, 27, 9, 40)), open: 110, high: 116, low: 112, close: 115, volume: 2000 };

  // Make c1 (candles3[23]) an UP candle close (so immediate prior candle is NOT a down candle)
  // Let's place the down candle (OB) 3 bars back at candles3[20]
  candles3[20] = { date: new Date(Date.UTC(2026, 4, 27, 9, 35)), open: 100, high: 101, low: 95, close: 96, volume: 1000 }; // Down candle (OB candidate)
  candles3[21] = { date: new Date(Date.UTC(2026, 4, 27, 9, 36)), open: 96, high: 98, low: 95, close: 97, volume: 1000 }; // Up candle
  candles3[22] = { date: new Date(Date.UTC(2026, 4, 27, 9, 37)), open: 97, high: 99, low: 96, close: 98, volume: 1000 }; // Up candle

  // Reset the engines
  const incEngine3 = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
  for (let j = 0; j <= 25; j++) {
    incEngine3.addCandle(candles3[j]);
  }
  
  // Verify OB is active
  let state = incEngine3.getState();
  assert.equal(state.orderBlocks.bullish.length, 1);
  assert.equal(state.breakerBlocks.bearish.length, 0);

  // Trigger a break of the OB at candles3[20] low (95) with a huge range that also wicks back above OB top (101)
  const breakCandle = {
    date: new Date(Date.UTC(2026, 4, 27, 9, 41)),
    open: 96,
    high: 105, // wicks high past OB top (101)
    low: 90,  // breaks OB bottom (95)
    close: 96,
    volume: 1000
  };

  // Add the breakout candle that has low=90 (breaks OB bottom) and high=105 (exceeds OB top)
  state = incEngine3.addCandle(breakCandle);
  
  // It should flip to a Bearish Breaker Block, but NOT be instantly mitigated by this same breakout candle
  assert.equal(state.breakerBlocks.bearish.length, 1, 'Bearish Breaker Block should not be instantly mitigated on breakout candle');
  
  // Add a subsequent candle that wicks above OB top (101) -> now it should mitigate
  const mitigateCandle = {
    date: new Date(Date.UTC(2026, 4, 27, 9, 42)),
    open: 96,
    high: 102, // high exceeds 101
    low: 95,
    close: 97,
    volume: 1000
  };
  state = incEngine3.addCandle(mitigateCandle);
  assert.equal(state.breakerBlocks.bearish.length, 0, 'Breaker should be mitigated on subsequent candle');
});

test('SMC Boundary Fix: StructureDetector findOrderBlocks detects OB ending on latest candle', () => {
  const candles = makeStableCandles(40, 100);
  
  // Set candidate bullish OB at index 36 (candles[36]): down candle
  candles[36] = { date: new Date(Date.UTC(2026, 4, 27, 9, 51)), open: 100, high: 101, low: 94, close: 95, volume: 1000 };
  
  // Next 3 candles rally strongly. Let's make the 3rd candle at index 39 be the latest candle (candles.length = 40)
  candles[37] = { date: new Date(Date.UTC(2026, 4, 27, 9, 52)), open: 95, high: 103, low: 94, close: 102, volume: 3000 };
  candles[38] = { date: new Date(Date.UTC(2026, 4, 27, 9, 53)), open: 102, high: 111, low: 101, close: 110, volume: 3000 };
  candles[39] = { date: new Date(Date.UTC(2026, 4, 27, 9, 54)), open: 110, high: 118, low: 109, close: 117, volume: 3000 };

  // Run order block detection
  const obs = findOrderBlocks(candles, 15);
  
  // The move ending on the latest candle (index 39) should be detected immediately!
  assert.equal(obs.orderBlocks.length, 1, 'Order block ending on latest candle should be detected immediately');
  assert.equal(obs.orderBlocks[0].type, 'BULL');
  assert.equal(obs.orderBlocks[0].low, 94);
  assert.equal(obs.orderBlocks[0].high, 101);
});
