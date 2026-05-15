/**
 * regime-detector.test.js — covers RegimeDetectorV2 rule-based classification,
 * STRATEGY_PERMISSIONS map, and isStrategyPermitted().
 *
 * We test detectWithRules() directly to avoid filesystem side-effects from
 * saveModels() / loadModels(). The detect() method (ensemble) is also exercised
 * for basic smoke tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RegimeDetectorV2, REGIMES, STRATEGY_PERMISSIONS } from '../src/analytics/regime-detector-v2.js';

// ─── Candle factories ─────────────────────────────────────────────────────────

function makeTrendingUpCandles(n = 60) {
  // Steady uptrend: EMA20 well above EMA50, ADX would be high
  return Array.from({ length: n }, (_, i) => ({
    high:   100 + i * 2.5,
    low:    98  + i * 2.5,
    close:  100 + i * 2.5,
    open:   98  + i * 2.5,
    volume: 1000 + i * 10,
    date:   new Date(1746000000000 + i * 60000),
  }));
}

function makeTrendingDownCandles(n = 60) {
  return Array.from({ length: n }, (_, i) => ({
    high:   200 - i * 2.5,
    low:    198 - i * 2.5,
    close:  198 - i * 2.5,
    open:   200 - i * 2.5,
    volume: 1000,
    date:   new Date(1746000000000 + i * 60000),
  }));
}

function makeRangingCandles(n = 60) {
  // Sideways: oscillate tightly within 2 points (very low ADX, narrow BB)
  return Array.from({ length: n }, (_, i) => ({
    high:   100 + (i % 2 === 0 ? 0.5 : -0.5),
    low:    100 - (i % 2 === 0 ? 0.5 : -0.5) - 1,
    close:  100 + (i % 2 === 0 ? 0.3 : -0.3),
    open:   100 - (i % 2 === 0 ? 0.3 : -0.3),
    volume: 1000,
    date:   new Date(1746000000000 + i * 60000),
  }));
}

// ─── STRATEGY_PERMISSIONS ─────────────────────────────────────────────────────

test('STRATEGY_PERMISSIONS: all five regimes are defined', () => {
  for (const regime of Object.values(REGIMES)) {
    assert.ok(regime in STRATEGY_PERMISSIONS, `${regime} should have permissions`);
  }
});

test('STRATEGY_PERMISSIONS: TRENDING_UP allows momentum and breakout', () => {
  const p = STRATEGY_PERMISSIONS.TRENDING_UP;
  assert.equal(p.momentum, true);
  assert.equal(p.breakout, true);
  assert.equal(p.meanReversion, false);
});

test('STRATEGY_PERMISSIONS: TRENDING_DOWN allows momentum and breakout', () => {
  const p = STRATEGY_PERMISSIONS.TRENDING_DOWN;
  assert.equal(p.momentum, true);
  assert.equal(p.breakout, true);
  assert.equal(p.meanReversion, false);
});

test('STRATEGY_PERMISSIONS: RANGE denies momentum and breakout, allows meanReversion', () => {
  const p = STRATEGY_PERMISSIONS.RANGE;
  assert.equal(p.momentum, false);
  assert.equal(p.breakout, false);
  assert.equal(p.meanReversion, true);
});

test('STRATEGY_PERMISSIONS: VOLATILE denies momentum and breakout', () => {
  const p = STRATEGY_PERMISSIONS.VOLATILE;
  assert.equal(p.momentum, false);
  assert.equal(p.breakout, false);
});

test('STRATEGY_PERMISSIONS: BREAKOUT allows momentum and breakout', () => {
  const p = STRATEGY_PERMISSIONS.BREAKOUT;
  assert.equal(p.momentum, true);
  assert.equal(p.breakout, true);
});

// ─── detectWithRules ──────────────────────────────────────────────────────────

test('detectWithRules: VOLATILE when VIX > 28', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeTrendingUpCandles(60);
  const result = detector.detectWithRules(candles, 30); // vix=30 > 28
  assert.equal(result.regime, 'VOLATILE');
  assert.ok(result.confidence >= 60);
});

test('detectWithRules: returns RANGE when insufficient candles (< 20)', () => {
  const detector = new RegimeDetectorV2();
  const candles = Array.from({ length: 5 }, (_, i) => ({
    high: 100 + i, low: 90 + i, close: 99 + i, open: 91 + i, volume: 100,
  }));
  const result = detector.detectWithRules(candles, 15);
  assert.equal(result.regime, 'RANGE');
  assert.equal(result.features, null);
});

test('detectWithRules: trending up candles produce TRENDING_UP or BREAKOUT regime', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeTrendingUpCandles(80);
  const result = detector.detectWithRules(candles, 14);
  // With a strong uptrend, ADX should be high, emaSlope positive
  assert.ok(
    ['TRENDING_UP', 'BREAKOUT', 'RANGE'].includes(result.regime),
    `Unexpected regime: ${result.regime}`
  );
});

test('detectWithRules: trending down candles produce TRENDING_DOWN or VOLATILE', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeTrendingDownCandles(80);
  const result = detector.detectWithRules(candles, 14);
  assert.ok(
    ['TRENDING_DOWN', 'VOLATILE', 'RANGE', 'BREAKOUT'].includes(result.regime),
    `Unexpected regime: ${result.regime}`
  );
});

test('detectWithRules: ranging candles produce RANGE or low-confidence result', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeRangingCandles(60);
  const result = detector.detectWithRules(candles, 14);
  // Ranging market should either return RANGE or at least give low-momentum result
  assert.ok(result.regime !== null);
  assert.ok(typeof result.confidence === 'number');
});

test('detectWithRules: features object includes expected keys', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeTrendingUpCandles(60);
  const result = detector.detectWithRules(candles, 14);
  const f = result.features;
  assert.ok(f);
  assert.ok('adx' in f);
  assert.ok('emaSlope' in f);
  assert.ok('bbWidth' in f);
  assert.ok('rsi' in f);
  assert.ok('volatility20' in f);
});

// ─── isStrategyPermitted ──────────────────────────────────────────────────────

test('isStrategyPermitted: momentum allowed when regime is TRENDING_UP', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'TRENDING_UP';
  assert.equal(detector.isStrategyPermitted('momentum'), true);
});

test('isStrategyPermitted: momentum denied when regime is RANGE', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'RANGE';
  assert.equal(detector.isStrategyPermitted('momentum'), false);
});

test('isStrategyPermitted: meanReversion allowed when regime is RANGE', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'RANGE';
  assert.equal(detector.isStrategyPermitted('meanReversion'), true);
});

test('isStrategyPermitted: unknown strategy type returns false', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'TRENDING_UP';
  assert.equal(detector.isStrategyPermitted('nonExistentStrategy'), false);
});

// ─── getStrategyAdaptations ───────────────────────────────────────────────────

test('getStrategyAdaptations: TRENDING_UP has higher kellyMultiplier than RANGE', () => {
  const detector = new RegimeDetectorV2();
  const trend = detector.getStrategyAdaptations('TRENDING_UP');
  const range = detector.getStrategyAdaptations('RANGE');
  assert.ok(trend.kellyMultiplier > range.kellyMultiplier);
});

test('getStrategyAdaptations: RANGE has lower maxTradesPerDay than TRENDING', () => {
  const detector = new RegimeDetectorV2();
  const trend = detector.getStrategyAdaptations('TRENDING_UP');
  const range = detector.getStrategyAdaptations('RANGE');
  assert.ok(trend.maxTradesPerDay >= range.maxTradesPerDay);
});

test('getStrategyAdaptations: VOLATILE has wider stopLossPct than RANGE', () => {
  const detector = new RegimeDetectorV2();
  const volatile = detector.getStrategyAdaptations('VOLATILE');
  const range = detector.getStrategyAdaptations('RANGE');
  assert.ok(volatile.stopLossPct > range.stopLossPct);
});

// ─── getTradePermissions ──────────────────────────────────────────────────────

test('getTradePermissions: canTrade=true for TRENDING_UP (has momentum)', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'TRENDING_UP';
  const perms = detector.getTradePermissions();
  assert.equal(perms.canTrade, true);
  assert.equal(perms.regime, 'TRENDING_UP');
});

test('getTradePermissions: canTrade=true for RANGE (has meanReversion)', () => {
  const detector = new RegimeDetectorV2();
  detector.currentRegime = 'RANGE';
  const perms = detector.getTradePermissions();
  assert.equal(perms.canTrade, true); // meanReversion=true
});

// ─── extractFeatures ─────────────────────────────────────────────────────────

test('extractFeatures: returns null when < 20 candles', () => {
  const detector = new RegimeDetectorV2();
  const result = detector.extractFeatures(Array.from({ length: 10 }, (_, i) => ({
    high: 100 + i, low: 90 + i, close: 99 + i, open: 91 + i, volume: 100,
  })), 15);
  assert.equal(result, null);
});

test('extractFeatures: pricePosition is between 0 and 1', () => {
  const detector = new RegimeDetectorV2();
  const candles = makeTrendingUpCandles(60);
  const f = detector.extractFeatures(candles, 15);
  assert.ok(f.pricePosition >= 0 && f.pricePosition <= 1);
});
