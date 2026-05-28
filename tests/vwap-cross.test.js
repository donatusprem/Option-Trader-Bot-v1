import { test } from 'node:test';
import assert from 'node:assert';
import { evaluateVWAPCross, CROSS_DEFAULTS } from '../src/analytics/vwap-signal.js';

// Helper: build N m5 bars from an array of closes (high/low/volume filled in).
const bars = (closes) => closes.map((c) => ({ high: c + 1, low: c - 1, close: c, volume: 1000 }));

// Rising series → EMA slope up. Length 25 (> emaSlowPeriod 21 + lookback + 1).
const rising = Array.from({ length: 25 }, (_, i) => 100 + i * 0.5); // 100 .. 112
// Falling series → EMA slope down.
const falling = Array.from({ length: 25 }, (_, i) => 120 - i * 0.5); // 120 .. 108

test('evaluateVWAPCross: fresh cross ABOVE VWAP + rising EMA → BUY_CALL', () => {
  const closes = rising;
  const n = closes.length;
  // vwap between prev and current so the last bar crosses up.
  const vwap = (closes[n - 2] + closes[n - 1]) / 2;
  const res = evaluateVWAPCross(bars(closes), { vwap, sd: 20 });
  assert.ok(res, 'expected a signal');
  assert.equal(res.direction, 'BUY_CALL');
  assert.equal(res.setup, 'VWAP_CROSS');
  assert.ok(res.stopLevel < vwap, 'CALL stop should sit below VWAP');
  assert.ok(res.targetLevel > vwap, 'CALL target should sit above VWAP');
});

test('evaluateVWAPCross: fresh cross BELOW VWAP + falling EMA → BUY_PUT', () => {
  const closes = falling;
  const n = closes.length;
  const vwap = (closes[n - 2] + closes[n - 1]) / 2; // prev above, curr below
  const res = evaluateVWAPCross(bars(closes), { vwap, sd: 20 });
  assert.ok(res, 'expected a signal');
  assert.equal(res.direction, 'BUY_PUT');
  assert.ok(res.stopLevel > vwap, 'PUT stop should sit above VWAP');
  assert.ok(res.targetLevel < vwap, 'PUT target should sit below VWAP');
});

test('evaluateVWAPCross: no cross (both bars same side) → null', () => {
  const closes = rising;
  const vwap = 50; // entire series well above VWAP, no cross this bar
  assert.equal(evaluateVWAPCross(bars(closes), { vwap, sd: 20 }), null);
});

test('evaluateVWAPCross: session immaturity (sd < minSD) → null', () => {
  const closes = rising;
  const n = closes.length;
  const vwap = (closes[n - 2] + closes[n - 1]) / 2;
  assert.equal(evaluateVWAPCross(bars(closes), { vwap, sd: CROSS_DEFAULTS.minSD - 1 }), null);
});

test('evaluateVWAPCross: EMA-slope filter blocks counter-trend cross', () => {
  // Rising series crosses UP, but force emaSlope on (default) — slope is up so CALL allowed.
  // Now flip: a cross DOWN on a rising series should be rejected by the slope filter.
  const closes = [...rising];
  const n = closes.length;
  // Make the very last bar dip below VWAP (cross down) while EMA still rising.
  const vwap = closes[n - 2] - 0.1;          // prev above vwap
  closes[n - 1] = vwap - 1;                    // curr below vwap → crossedDown
  const res = evaluateVWAPCross(bars(closes), { vwap, sd: 20 });
  assert.equal(res, null, 'down-cross against rising EMA must be filtered out');
});

test('evaluateVWAPCross: emaSlope:false allows the cross regardless of slope', () => {
  const closes = [...rising];
  const n = closes.length;
  const vwap = closes[n - 2] - 0.1;
  closes[n - 1] = vwap - 1; // cross down on rising series
  const res = evaluateVWAPCross(bars(closes), { vwap, sd: 20 }, { emaSlope: false });
  assert.ok(res, 'with slope filter off, the down-cross should fire');
  assert.equal(res.direction, 'BUY_PUT');
});
