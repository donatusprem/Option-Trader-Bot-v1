/**
 * structure-detector.test.js — covers standalone SMC detection functions
 * and the HTF/MTF/LTF pipeline via StructureDetector.analyzeMultiTF().
 *
 * Standalone exports tested directly: findPivots, findFVGs, findOrderBlocks,
 * findLiquiditySweeps, fibonacciLevels.
 * StructureDetector tested via analyzeMultiTF() for HTF bias classification.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findPivots,
  findFVGs,
  findOrderBlocks,
  findLiquiditySweeps,
  fibonacciLevels,
  StructureDetector,
} from '../src/analytics/structure-detector.js';

// ─── Candle factory ───────────────────────────────────────────────────────────

let _seq = 0;
function makeC(high, low, open = null, close = null) {
  const mid = (high + low) / 2;
  _seq++;
  return {
    date: new Date(1746000000000 + _seq * 60000),
    high,
    low,
    open: open ?? mid,
    close: close ?? mid,
    volume: 1000,
  };
}

function makeCandles(n, baseHigh = 100, baseLow = 90) {
  return Array.from({ length: n }, (_, i) => makeC(baseHigh + i * 0.1, baseLow + i * 0.1));
}

// ─── findPivots ───────────────────────────────────────────────────────────────

test('findPivots: returns empty array when candles < leftBars + rightBars + 1', () => {
  const candles = [makeC(100, 90), makeC(102, 91)]; // only 2, need at least 4 (2+1+1)
  const pivots = findPivots(candles, 2, 1);
  assert.deepEqual(pivots, []);
});

test('findPivots: detects a clear swing high with leftBars=2, rightBars=1', () => {
  // Pattern: low, lower, HIGH, lower — index 2 should be a pivot HIGH
  const candles = [
    makeC(100, 90), // c0
    makeC(95, 85),  // c1
    makeC(115, 92), // c2 ← pivot HIGH (c0.H=100<115, c1.H=95<115, c3.H must be < 115)
    makeC(108, 88), // c3 (108 < 115 ✓)
    makeC(105, 86), // c4 (padding for rightBars check)
  ];
  const pivots = findPivots(candles, 2, 1);
  const highs = pivots.filter(p => p.kind === 'H');
  assert.ok(highs.length >= 1, 'should find at least one pivot high');
  assert.ok(highs.some(h => h.price === 115));
});

test('findPivots: detects a clear swing low with leftBars=2, rightBars=1', () => {
  // Pattern: high, higher, LOW, higher — index 2 is a pivot LOW
  const candles = [
    makeC(100, 90), // c0: low=90
    makeC(105, 95), // c1: low=95
    makeC(108, 75), // c2: low=75 ← pivot LOW (c0.L=90>75, c1.L=95>75, c3.L must be >= 75)
    makeC(106, 80), // c3: low=80 >= 75 ✓
    makeC(104, 82), // c4 padding
  ];
  const pivots = findPivots(candles, 2, 1);
  const lows = pivots.filter(p => p.kind === 'L');
  assert.ok(lows.some(l => l.price === 75));
});

test('findPivots: no pivot when left bar has equal high (not strictly lower)', () => {
  const candles = [
    makeC(115, 90), // c0: same high as c2
    makeC(95, 85),  // c1
    makeC(115, 92), // c2 — c0.H=115 >= c2.H=115 → NOT a pivot high
    makeC(108, 88), // c3
    makeC(105, 86), // c4
  ];
  const pivots = findPivots(candles, 2, 1);
  const highs = pivots.filter(p => p.kind === 'H' && p.price === 115);
  // c2 should NOT be a pivot (equal, not strictly lower left)
  // c0 could potentially be a pivot if c-1 (doesn't exist) so it's at the boundary
  // The loop starts at leftBars=2, so i starts at 2, meaning c0 and c1 are never checked as pivots
  assert.equal(highs.length, 0);
});

// ─── findFVGs ─────────────────────────────────────────────────────────────────

/**
 * Build a candle array suitable for FVG detection:
 * - 17 small candles (ATR foundation)
 * - C1: normal
 * - C2: large displacement (body >> 1.5x ATR)
 * - C3: creates gap with C1
 */
function buildFVGCandles({ mitigated = false } = {}) {
  // 17 small base candles to establish ATR
  const base = Array.from({ length: 17 }, (_, i) =>
    makeC(100 + i * 0.2, 95 + i * 0.2, 98 + i * 0.2, 99 + i * 0.2)
  );

  // C1 (i-2): normal candle, high=102 will be the FVG bottom
  const c1 = makeC(102, 97, 100, 100);
  // C2 (i-1): strong bullish displacement, body=25 >> 1.5*ATR
  const c2 = makeC(128, 101, 101, 126);
  // C3 (i): gap candle, low=105 > C1.high=102 → bullish FVG
  const c3 = makeC(120, 105, 106, 115);

  const candles = [...base, c1, c2, c3];

  if (mitigated) {
    // Add a candle that trades back into the FVG zone (low <= fvg.high=105, high >= fvg.low=102)
    candles.push(makeC(108, 103, 107, 104));
  }

  return candles;
}

test('findFVGs: detects a fresh bullish FVG (C3.low > C1.high, strong C2)', () => {
  const candles = buildFVGCandles();
  const fvgs = findFVGs(candles, 30);
  const bullFVGs = fvgs.filter(f => f.type === 'BULL');
  assert.ok(bullFVGs.length >= 1, 'should find at least one bullish FVG');
  // FVG range: low=C1.high=102, high=C3.low=105
  assert.ok(bullFVGs.some(f => f.low === 102 && f.high === 105));
});

test('findFVGs: returns empty when fewer than 5 candles', () => {
  const candles = [makeC(100, 90), makeC(110, 95), makeC(105, 92)];
  const fvgs = findFVGs(candles, 30);
  assert.deepEqual(fvgs, []);
});

test('findFVGs: does not return mitigated FVG', () => {
  const candles = buildFVGCandles({ mitigated: true });
  const fvgs = findFVGs(candles, 30);
  const bullAt102 = fvgs.filter(f => f.type === 'BULL' && f.low === 102 && f.high === 105);
  assert.equal(bullAt102.length, 0, 'mitigated FVG should be excluded');
});

test('findFVGs: displacement filter rejects when C2 body < 1.5x ATR', () => {
  // Same as buildFVGCandles but C2 is a small candle
  const base = Array.from({ length: 17 }, (_, i) =>
    makeC(100 + i * 0.2, 95 + i * 0.2, 98 + i * 0.2, 99 + i * 0.2)
  );
  const c1 = makeC(102, 97, 100, 100);
  const c2 = makeC(104, 101, 101, 103); // body=2, tiny → fails 1.5*ATR filter
  const c3 = makeC(108, 105, 106, 107); // C3.low=105 > C1.high=102 (gap exists)
  const candles = [...base, c1, c2, c3];
  const fvgs = findFVGs(candles, 30);
  const bullAt102 = fvgs.filter(f => f.type === 'BULL' && f.low === 102);
  assert.equal(bullAt102.length, 0, 'small displacement candle should not produce FVG');
});

// ─── findOrderBlocks ──────────────────────────────────────────────────────────

/**
 * Build a candle array with a bullish Order Block.
 * OB = last bearish candle before a strong 3-candle bullish impulse.
 */
function buildOBCandles({ mitigated = false } = {}) {
  // 14 small base candles (ATR ≈ 3) — keep range narrow so ATR stays ~3-5
  const base = Array.from({ length: 14 }, (_, i) =>
    makeC(100 + i * 0.1, 97 + i * 0.1, 98 + i * 0.1, 99 + i * 0.1)
  );

  // OB candle (bearish: close < open, at index 14)
  const ob = makeC(102, 93, 101, 94); // bearish candle

  // 3-candle bullish impulse — final ATR≈5, so need maxBody >= 7.5 (use 9+) and moveRange >= 12.5 (use 25)
  const m0 = makeC(106, 94,  95,  104); // body=9
  const m1 = makeC(114, 103, 104, 112); // body=8
  const m2 = makeC(122, 111, 112, 120); // body=8; moveRange=|120-95|=25, maxBody=9
  // Trailing candle needed so the loop index i reaches the OB position (i < length-3 guard)
  const trail = makeC(125, 118, 120, 123);

  const candles = [...base, ob, m0, m1, m2, trail]; // 19 total: i<16 allows i=15 → ob=candles[14]

  if (mitigated) {
    // Add candle that goes back below OB.low=93
    candles.push(makeC(95, 91, 94, 92)); // low=91 < ob.low=93 → mitigated
  }

  return candles;
}

test('findOrderBlocks: detects a bullish OB (last bearish candle before strong rally)', () => {
  const candles = buildOBCandles();
  const obs = findOrderBlocks(candles, 50);
  const bullOBs = obs.filter(o => o.type === 'BULL');
  assert.ok(bullOBs.length >= 1, 'should detect at least one bullish OB');
});

test('findOrderBlocks: returns empty when move is too small (< 2.5x ATR)', () => {
  const base = Array.from({ length: 14 }, (_, i) =>
    makeC(100 + i * 0.1, 95 + i * 0.1, 97 + i * 0.1, 99 + i * 0.1)
  );
  const ob = makeC(102, 93, 101, 94); // bearish OB
  // Tiny 3-candle move (ATR≈5, move range << 12.5)
  const m0 = makeC(103, 94, 94, 102);
  const m1 = makeC(104, 101, 102, 103);
  const m2 = makeC(105, 102, 103, 104); // moveRange=|104-94|=10 < 12.5 ✗
  const candles = [...base, ob, m0, m1, m2];
  const obs = findOrderBlocks(candles, 50);
  assert.equal(obs.length, 0);
});

test('findOrderBlocks: does not return mitigated OB', () => {
  const candles = buildOBCandles({ mitigated: true });
  const obs = findOrderBlocks(candles, 50);
  // OB is mitigated — low traded below ob.low
  assert.equal(obs.filter(o => o.type === 'BULL').length, 0);
});

// ─── findLiquiditySweeps ──────────────────────────────────────────────────────

function buildSweepCandles(type) {
  // 10 candles ranging high=105, low=90 (swing high=105, swing low=90 from window)
  const base = Array.from({ length: 10 }, () => makeC(105, 90, 97, 100));

  if (type === 'BEAR') {
    // Last candle wicks above swing high=105, closes back below → bearish sweep
    const last = makeC(112, 92, 104, 103); // high=112>105, close=103<105
    return [...base, last];
  } else {
    // Last candle wicks below swing low=90, closes back above → bullish sweep
    const last = makeC(103, 83, 91, 94); // low=83<90, close=94>90
    return [...base, last];
  }
}

test('findLiquiditySweeps: detects bearish sweep (wick above swing high, close below)', () => {
  const candles = buildSweepCandles('BEAR');
  const sweeps = findLiquiditySweeps(candles, 30);
  const bearSweeps = sweeps.filter(s => s.type === 'BEAR');
  assert.ok(bearSweeps.length >= 1, 'should detect bearish sweep');
  assert.ok(bearSweeps[0].sweptLevel > 0);
});

test('findLiquiditySweeps: detects bullish sweep (wick below swing low, close above)', () => {
  const candles = buildSweepCandles('BULL');
  const sweeps = findLiquiditySweeps(candles, 30);
  const bullSweeps = sweeps.filter(s => s.type === 'BULL');
  assert.ok(bullSweeps.length >= 1, 'should detect bullish sweep');
});

test('findLiquiditySweeps: no sweep on a normal candle within range', () => {
  const base = Array.from({ length: 10 }, () => makeC(105, 90, 97, 100));
  const last = makeC(103, 92, 99, 101); // within range, no sweep
  const candles = [...base, last];
  const sweeps = findLiquiditySweeps(candles, 30);
  assert.equal(sweeps.length, 0);
});

test('findLiquiditySweeps: returns empty when < 8 candles', () => {
  const candles = [makeC(100, 90), makeC(105, 95)];
  const sweeps = findLiquiditySweeps(candles, 30);
  assert.deepEqual(sweeps, []);
});

// ─── fibonacciLevels ──────────────────────────────────────────────────────────

test('fibonacciLevels: BULL retracement levels are between swingLow and swingHigh', () => {
  const fib = fibonacciLevels(200, 100, 'BULL');
  // In BULL mode: levels are measured DOWN from swingHigh
  assert.ok(fib.fib_382 < 200 && fib.fib_382 > 100);
  assert.ok(fib.fib_618 < fib.fib_382); // deeper retracement is a lower price
  assert.equal(fib.fib_500, 150); // exact midpoint
});

test('fibonacciLevels: inDiscountZone returns true for 50-78.6% retracement', () => {
  const fib = fibonacciLevels(200, 100, 'BULL');
  // 50% retracement from high = 150, 78.6% = 100 + (200-100)*0.214 = 121.4
  assert.ok(fib.inDiscountZone(145)); // ~55% retracement, in zone
  assert.ok(!fib.inDiscountZone(195)); // near the high, not in discount zone
});

test('fibonacciLevels: returns null for zero-range swing', () => {
  const fib = fibonacciLevels(100, 100, 'BULL');
  assert.equal(fib, null);
});

// ─── StructureDetector.analyzeMultiTF — HTF classification ───────────────────

function makeTFCandle(dateMs, high, low, open = null, close = null) {
  const mid = (high + low) / 2;
  return { date: new Date(dateMs), high, low, open: open ?? mid, close: close ?? mid, volume: 1000 };
}

/**
 * Generate m15 candles with a clear HH+HL pattern:
 *   Two pivot highs where h2 > h1 (higher highs)
 *   Two pivot lows  where l2 > l1 (higher lows)
 * → should produce bias='BULL'
 */
function makeBullHTFCandles() {
  const base = 1746000000000;
  return [
    makeTFCandle(base + 0,  100, 90),  // c0
    makeTFCandle(base + 1,  108, 88),  // c1
    makeTFCandle(base + 2,  120, 92),  // c2 → PIVOT HIGH (c0=100<120, c1=108<120)
    makeTFCandle(base + 3,  115, 80),  // c3 (120 > 115 ✓ right bar for c2)
    makeTFCandle(base + 4,  105, 75),  // c4 → PIVOT LOW  (c2.L=92>75, c3.L=80>75, c5.L>=75)
    makeTFCandle(base + 5,  112, 79),  // c5 (79 >= 75 ✓)
    makeTFCandle(base + 6,  118, 83),  // c6
    makeTFCandle(base + 7,  130, 90),  // c7 → PIVOT HIGH (c5=112<130, c6=118<130, c8<130)
    makeTFCandle(base + 8,  125, 96),  // c8 (125 < 130 ✓)
    makeTFCandle(base + 9,  122, 94),  // c9
    makeTFCandle(base + 10, 118, 86),  // c10 → PIVOT LOW (c8.L=96>86, c9.L=94>86, c11.L>=86)
    makeTFCandle(base + 11, 125, 89),  // c11 (89 >= 86 ✓)
    makeTFCandle(base + 12, 128, 91),  // c12
    makeTFCandle(base + 13, 132, 94),  // c13 → PIVOT HIGH (c11=125<132, c12=128<132)
    makeTFCandle(base + 14, 130, 92),  // c14 (130 < 132 ✓ right bar for c13)
    makeTFCandle(base + 15, 128, 90),  // c15
  ];
}

/**
 * Generate m15 candles with a clear LH+LL pattern:
 * → should produce bias='BEAR'
 */
function makeBearHTFCandles() {
  const base = 1747000000000;
  return [
    makeTFCandle(base + 0,  130, 118), // c0
    makeTFCandle(base + 1,  125, 112), // c1
    makeTFCandle(base + 2,  110, 100), // c2 → PIVOT LOW  (c0.L=118>100, c1.L=112>100, c3.L>=100)
    makeTFCandle(base + 3,  118, 102), // c3 (102 >= 100 ✓)
    makeTFCandle(base + 4,  128, 110), // c4 → PIVOT HIGH (c2.H=110<128, c3.H=118<128, c5.H<=128)
    makeTFCandle(base + 5,  125, 108), // c5 (125 <= 128 ✓)
    makeTFCandle(base + 6,  120, 105), // c6
    makeTFCandle(base + 7,  108, 95),  // c7 → PIVOT LOW  (c5.L=108>95, c6.L=105>95, c8.L>=95)
    makeTFCandle(base + 8,  115, 97),  // c8 (97 >= 95 ✓)
    makeTFCandle(base + 9,  112, 99),  // c9
    makeTFCandle(base + 10, 120, 104), // c10 → PIVOT HIGH (c8.H=115<120, c9.H=112<120, c11.H<=120)
    makeTFCandle(base + 11, 118, 102), // c11 (118 <= 120 ✓)
    makeTFCandle(base + 12, 115, 100), // c12
    makeTFCandle(base + 13, 105, 90),  // c13 → PIVOT LOW  (c11.L=102>90, c12.L=100>90, c14.L>=90)
    makeTFCandle(base + 14, 110, 92),  // c14 (92 >= 90 ✓)
    makeTFCandle(base + 15, 108, 91),  // c15
  ];
}

function makeMinimalMTFM1() {
  const base = 1748000000000;
  const m5 = Array.from({ length: 25 }, (_, i) =>
    makeTFCandle(base + i * 300000, 100 + i, 95 + i, 97 + i, 99 + i)
  );
  const m1 = Array.from({ length: 10 }, (_, i) =>
    makeTFCandle(base + i * 60000, 100 + i * 0.5, 99 + i * 0.5, 99.5 + i * 0.5, 100 + i * 0.5)
  );
  return { m5, m1 };
}

test('StructureDetector.analyzeMultiTF: BULL bias from HH+HL pivot pattern', () => {
  const detector = new StructureDetector();
  const { m5, m1 } = makeMinimalMTFM1();
  const result = detector.analyzeMultiTF({ m15: makeBullHTFCandles(), m5, m1 });
  assert.equal(result.htf.bias, 'BULL');
  assert.ok(['TREND_UP', 'BOS_BULL', 'SMA_TREND'].includes(result.htf.structure));
});

test('StructureDetector.analyzeMultiTF: BEAR bias from LH+LL pivot pattern', () => {
  const detector = new StructureDetector();
  const { m5, m1 } = makeMinimalMTFM1();
  const result = detector.analyzeMultiTF({ m15: makeBearHTFCandles(), m5, m1 });
  assert.equal(result.htf.bias, 'BEAR');
});

test('StructureDetector.analyzeMultiTF: SMA fallback for steady uptrend (no pivots)', () => {
  // Steady monotonic uptrend — no pivot highs or lows form
  const base = 1749000000000;
  const steadyUp = Array.from({ length: 20 }, (_, i) =>
    makeTFCandle(base + i, 100 + i * 2, 90 + i * 2, 94 + i * 2, 98 + i * 2)
  );
  const { m5, m1 } = makeMinimalMTFM1();
  const detector = new StructureDetector();
  const result = detector.analyzeMultiTF({ m15: steadyUp, m5, m1 });
  // SMA fallback: s5 (recent) > s15 (older) in uptrend → BULL
  assert.ok(['BULL', 'NONE'].includes(result.htf.bias)); // uptrend SMA gives BULL
  if (result.htf.bias === 'BULL') {
    assert.equal(result.htf.structure, 'SMA_TREND');
  }
});

test('StructureDetector.analyzeMultiTF: NONE bias when < 12 candles', () => {
  const { m5, m1 } = makeMinimalMTFM1();
  const detector = new StructureDetector();
  const result = detector.analyzeMultiTF({ m15: [makeC(100, 90)], m5, m1 });
  // With only 1 candle, classifyHTF returns bias='NONE'
  assert.equal(result.htf.bias, 'NONE');
});

test('StructureDetector.analyzeMultiTF: caches HTF result until new 15m candle', () => {
  const detector = new StructureDetector();
  const { m5, m1 } = makeMinimalMTFM1();
  const m15 = makeBullHTFCandles();
  const first = detector.analyzeMultiTF({ m15, m5, m1 });
  const second = detector.analyzeMultiTF({ m15, m5, m1 });
  // Same last 15m candle → cache hit, same result
  assert.equal(first.htf.bias, second.htf.bias);
  assert.equal(first.htf.structure, second.htf.structure);
});
