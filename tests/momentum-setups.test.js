/**
 * tests/momentum-setups.test.js — Path D trend-continuation + ORB evaluators.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateTrendContinuation, evaluateORB, atrFromTail } from '../src/analytics/momentum-setups.js';

const ATR = 10;

describe('trend-continuation', () => {
  test('downtrend VWAP loss → BUY_PUT, stop above, target below', () => {
    const r = evaluateTrendContinuation({ regime: 'TREND_DOWN', spot: 100, prevClose: 102, prevVwap: 101, vwap: 100.5, pdh: null, atrAbs: ATR });
    assert.ok(r, 'expected a signal');
    assert.equal(r.direction, 'BUY_PUT');
    assert.ok(r.stopLossIndex > 100, 'stop above spot');
    assert.ok(r.targetIndex < 100, 'target below spot');
    // asymmetric: target distance ~2x stop distance
    assert.ok(Math.abs(100 - r.targetIndex) > Math.abs(r.stopLossIndex - 100));
  });

  test('uptrend VWAP gain → BUY_CALL', () => {
    const r = evaluateTrendContinuation({ regime: 'TREND_UP', spot: 100, prevClose: 97, prevVwap: 98, vwap: 99, pdh: null, atrAbs: ATR });
    assert.ok(r, 'expected a signal');
    assert.equal(r.direction, 'BUY_CALL');
    assert.equal(r.reason, 'VWAP_GAIN_UPTREND');
    assert.ok(r.stopLossIndex < 100 && r.targetIndex > 100);
  });

  test('downtrend without VWAP loss → null', () => {
    assert.equal(evaluateTrendContinuation({ regime: 'TREND_DOWN', spot: 100, prevClose: 99, prevVwap: 101, vwap: 100.5, atrAbs: ATR }), null);
  });

  test('RANGE regime → null', () => {
    assert.equal(evaluateTrendContinuation({ regime: 'RANGE', spot: 100, prevClose: 102, prevVwap: 101, vwap: 100.5, atrAbs: ATR }), null);
  });

  test('invalid ATR → null', () => {
    assert.equal(evaluateTrendContinuation({ regime: 'TREND_DOWN', spot: 100, prevClose: 102, prevVwap: 101, vwap: 100.5, atrAbs: 0 }), null);
  });
});

describe('ORB', () => {
  test('morning break of OR high → BUY_CALL', () => {
    const r = evaluateORB({ spot: 101, prevClose: 99.5, orh: 100, orl: 95, mins: 600, atrAbs: ATR });
    assert.ok(r); assert.equal(r.direction, 'BUY_CALL'); assert.equal(r.setup, 'ORB');
  });
  test('morning break of OR low → BUY_PUT', () => {
    const r = evaluateORB({ spot: 94, prevClose: 95.5, orh: 100, orl: 95, mins: 600, atrAbs: ATR });
    assert.ok(r); assert.equal(r.direction, 'BUY_PUT');
  });
  test('after morning window → null', () => {
    assert.equal(evaluateORB({ spot: 101, prevClose: 99.5, orh: 100, orl: 95, mins: 800, atrAbs: ATR }), null);
  });
  test('no break → null', () => {
    assert.equal(evaluateORB({ spot: 98, prevClose: 97, orh: 100, orl: 95, mins: 600, atrAbs: ATR }), null);
  });
});

describe('atrFromTail', () => {
  test('positive for a normal tail', () => {
    const tail = Array.from({ length: 20 }, (_, i) => ({ high: 100 + i + 1, low: 100 + i - 1, close: 100 + i }));
    assert.ok(atrFromTail(tail) > 0);
  });
  test('null for too-short input', () => {
    assert.equal(atrFromTail([{ high: 1, low: 0, close: 0.5 }]), null);
    assert.equal(atrFromTail(null), null);
  });
});
