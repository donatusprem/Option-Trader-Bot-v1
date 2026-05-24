/**
 * tests/range-reversion.test.js
 * Unit tests for the Path B RANGE-regime buy-side fade evaluator.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRangeReversion, RANGE_REVERSION_DEFAULTS } from '../src/analytics/range-reversion.js';

// Monotonic decline → RSI ≈ 0, last close sits at the range low.
function declining(n, start = 100, step = 0.5) {
  const a = []; let c = start;
  for (let i = 0; i < n; i++) { a.push({ high: c + 1, low: c - 1, close: c, volume: 1000 }); c -= step; }
  return a;
}
// Monotonic rise → RSI ≈ 100, last close sits at the range high.
function rising(n, start = 80, step = 0.5) {
  const a = []; let c = start;
  for (let i = 0; i < n; i++) { a.push({ high: c + 1, low: c - 1, close: c, volume: 1000 }); c += step; }
  return a;
}
const last = (m5) => m5[m5.length - 1].close;

describe('range-reversion — entries', () => {
  test('oversold at range low → BUY_CALL with sane levels', () => {
    const m5 = declining(40);
    const r = evaluateRangeReversion(m5, last(m5));
    assert.ok(r, 'expected a recommendation');
    assert.equal(r.direction, 'BUY_CALL');
    assert.equal(r.optionType, 'CE');
    assert.ok(r.stopLossIndex < last(m5), 'stop below spot for a long fade');
    assert.ok(r.targetIndex > last(m5), 'target (mid) above spot for a long fade');
    assert.ok(r.rr >= RANGE_REVERSION_DEFAULTS.minRR, 'reward/risk clears the floor');
    assert.ok(r.rsi <= RANGE_REVERSION_DEFAULTS.rsiOversold);
  });

  test('overbought at range high → BUY_PUT with sane levels', () => {
    const m5 = rising(40);
    const r = evaluateRangeReversion(m5, last(m5));
    assert.ok(r, 'expected a recommendation');
    assert.equal(r.direction, 'BUY_PUT');
    assert.equal(r.optionType, 'PE');
    assert.ok(r.stopLossIndex > last(m5), 'stop above spot for a short fade');
    assert.ok(r.targetIndex < last(m5), 'target (mid) below spot for a short fade');
    assert.ok(r.rsi >= RANGE_REVERSION_DEFAULTS.rsiOverbought);
  });
});

describe('range-reversion — no-trade guards', () => {
  test('not at an edge → null', () => {
    const m5 = declining(40);
    // edgePct 0 means spot must be at/below the exact range low; it isn't.
    assert.equal(evaluateRangeReversion(m5, last(m5), { edgePct: 0 }), null);
  });

  test('reward/risk below floor → null', () => {
    const m5 = declining(40);
    assert.equal(evaluateRangeReversion(m5, last(m5), { minRR: 100 }), null);
  });

  test('no real range (zero band) → null', () => {
    const flat = Array.from({ length: 40 }, () => ({ high: 100, low: 100, close: 100, volume: 1000 }));
    assert.equal(evaluateRangeReversion(flat, 100), null);
  });

  test('insufficient history → null', () => {
    assert.equal(evaluateRangeReversion(declining(10), 95), null);
  });

  test('bad inputs → null', () => {
    assert.equal(evaluateRangeReversion(null, 100), null);
    assert.equal(evaluateRangeReversion(declining(40), NaN), null);
  });
});
