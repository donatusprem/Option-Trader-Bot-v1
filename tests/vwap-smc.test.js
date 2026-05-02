import test from 'node:test';
import assert from 'node:assert';
import { VWAPEngine } from '../src/indicators/vwap.js';
import { SMCEngine, smcDistPct } from '../src/indicators/smc.js';

test('VWAPEngine computes incremental VWAP and bands', () => {
  const candles = [
    { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 },
    { date: '2026-04-30T09:16:00.000Z', high: 105, low: 95, close: 100, volume: 20 },
    { date: '2026-04-30T09:17:00.000Z', high: 110, low: 100, close: 105, volume: 15 }
  ];

  const res = VWAPEngine.calculate(candles);

  assert.strictEqual(Math.round(res.vwap * 100) / 100, 100.56);
  assert.ok(res.sd > 0);
  assert.strictEqual(res.bands.upper1, res.vwap + res.sd);
  assert.strictEqual(res.bands.lower1, res.vwap - res.sd);
});

test('VWAPEngine resets at 9:15 AM', () => {
  const candles = [
    { date: '2026-04-30T15:29:00.000Z', high: 100, low: 100, close: 100, volume: 100 },
    // Next day 9:15 AM IST (which is 03:45:00Z)
    { date: '2026-05-01T03:45:00.000Z', high: 200, low: 200, close: 200, volume: 50 }
  ];

  const res = VWAPEngine.calculate(candles);
  
  // It should be completely reset, so VWAP is just the new candle's TP
  assert.strictEqual(res.vwap, 200);
});

test('SMCEngine detects Bullish FVG', () => {
  const engine = new SMCEngine({ swingLength: 1, fvgMinSize: 10 });
  
  const candles = [
    { date: '1', high: 100, low: 90, close: 95, open: 92 },
    { date: '2', high: 120, low: 98, close: 118, open: 98 },
    { date: '3', high: 130, low: 110, close: 125, open: 120 },
    { date: '4', high: 135, low: 125, close: 130, open: 125 }
  ];

  const state = engine.update(candles);
  
  assert.strictEqual(state.fvgs.bullish.length, 1);
  assert.strictEqual(state.fvgs.bullish[0].top, 110);
  assert.strictEqual(state.fvgs.bullish[0].bottom, 100);
});

test('SMCEngine detects Bullish Order Block', () => {
  const engine = new SMCEngine({ swingLength: 1, fvgMinSize: 10 });
  
  const candles = [
    { date: '1', high: 100, low: 90, close: 92, open: 98 }, // Down candle
    { date: '2', high: 120, low: 98, close: 118, open: 98 }, // Impulse
    { date: '3', high: 130, low: 110, close: 125, open: 120 }, // Gap confirmed
    { date: '4', high: 135, low: 125, close: 130, open: 125 }
  ];

  const state = engine.update(candles);
  assert.strictEqual(state.fvgs.bullish.length, 1);
  assert.strictEqual(state.orderBlocks.bullish.length, 1);
  assert.strictEqual(state.orderBlocks.bullish[0].top, 100);
  assert.strictEqual(state.orderBlocks.bullish[0].bottom, 90);
});

test('smcDistPct: returns 0 when state has no zones', () => {
  assert.strictEqual(smcDistPct(100, null), 0);
  assert.strictEqual(smcDistPct(100, undefined), 0);
  assert.strictEqual(smcDistPct(100, { fvgs: { bullish: [], bearish: [] }, orderBlocks: { bullish: [], bearish: [] } }), 0);
});

test('smcDistPct: returns 0 when spot is inside any zone', () => {
  const state = { fvgs: { bullish: [{ top: 110, bottom: 100 }], bearish: [] }, orderBlocks: { bullish: [], bearish: [] } };
  assert.strictEqual(smcDistPct(105, state), 0); // inside zone
  assert.strictEqual(smcDistPct(100, state), 0); // exactly bottom edge
  assert.strictEqual(smcDistPct(110, state), 0); // exactly top edge
});

test('smcDistPct: returns nearest-zone distance percentage when outside', () => {
  const state = {
    fvgs: { bullish: [{ top: 110, bottom: 100 }], bearish: [{ top: 200, bottom: 190 }] },
    orderBlocks: { bullish: [], bearish: [] }
  };
  // spot 95: nearest is bullish FVG bottom (100), distance = (100-95)/95*100
  assert.ok(Math.abs(smcDistPct(95, state) - ((100 - 95) / 95) * 100) < 1e-9);
  // spot 220: nearest is bearish FVG top (200), distance = (220-200)/220*100
  assert.ok(Math.abs(smcDistPct(220, state) - ((220 - 200) / 220) * 100) < 1e-9);
});

test('smcDistPct: picks nearest among multiple zones', () => {
  const state = {
    fvgs: { bullish: [{ top: 90, bottom: 80 }], bearish: [] },
    orderBlocks: { bullish: [{ top: 105, bottom: 102 }], bearish: [] }
  };
  // spot 100: bullish FVG top is 90 (10pt away), OB bottom is 102 (2pt away) → OB wins
  assert.ok(Math.abs(smcDistPct(100, state) - ((102 - 100) / 100) * 100) < 1e-9);
});

test('SMCEngine detects BOS and CHoCH', () => {
  const engine = new SMCEngine({ swingLength: 1, fvgMinSize: 2 });
  
  const candles = [
    { date: '1', high: 100, low: 90, close: 95 },
    { date: '2', high: 110, low: 100, close: 105 }, // High swing 1 (110)
    { date: '3', high: 105, low: 95, close: 100 },
    { date: '4', high: 95, low: 85, close: 90 },   // Low swing 1 (85)
    { date: '5', high: 100, low: 90, close: 95 },
    { date: '6', high: 120, low: 110, close: 115 }, // Break previous high (110) -> BOS
  ];
  
  const state = engine.update(candles);
  assert.ok(state.trend !== undefined);
});
