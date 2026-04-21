import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bsmPrice,
  bsmDelta,
  historicalVolatility,
  roundToTick,
  fractionalKelly
} from '../src/utils/math.js';

test('Black-Scholes prices calls and puts with positive time value', () => {
  const call = bsmPrice('CE', 24000, 24000, 7 / 365, 0.065, 0.18);
  const put = bsmPrice('PE', 24000, 24000, 7 / 365, 0.065, 0.18);

  assert.ok(call > 0);
  assert.ok(put > 0);
  assert.ok(call > put, 'call should be slightly higher with positive rates');
});

test('delta stays inside expected option bounds', () => {
  const callDelta = bsmDelta('CE', 24100, 24000, 7 / 365, 0.065, 0.18);
  const putDelta = bsmDelta('PE', 23900, 24000, 7 / 365, 0.065, 0.18);

  assert.ok(callDelta > 0 && callDelta < 1);
  assert.ok(putDelta < 0 && putDelta > -1);
});

test('risk utilities return bounded values', () => {
  assert.equal(roundToTick(10.023, 0.05), 10);
  assert.equal(roundToTick(10.026, 0.05), 10.05);

  const vol = historicalVolatility([100, 101, 99, 102, 103, 101], 252);
  assert.ok(Number.isFinite(vol));
  assert.ok(vol > 0);

  const fraction = fractionalKelly(0.45, 2, 0.5, 0.3, 0.05);
  assert.ok(fraction >= 0 && fraction <= 1);
});
