import test from 'node:test';
import assert from 'node:assert';
import VolumeProfileEngine from '../src/analytics/volume-profile.js';

test('getLevels(currentPrice) returns BULLISH_BIAS when price > POC', () => {
  const vp = new VolumeProfileEngine(0.5);
  // POC = 100; large vol at 101 widens vaHigh to 101, so 100.5 sits inside VA above POC
  vp.update(100, 500);
  vp.update(101, 400);
  vp.update(99, 50);

  const levels = vp.getLevels(100.5);
  assert.strictEqual(levels.poc, 100);
  assert.strictEqual(levels.sentiment, 'BULLISH_BIAS');
});

test('getLevels(currentPrice) returns EXTREME_BEARISH below VAL', () => {
  const vp = new VolumeProfileEngine(0.5);
  for (let p = 95; p <= 105; p += 0.5) vp.update(p, 100);
  vp.update(100, 1000); // dominant POC

  const levels = vp.getLevels(80);
  assert.strictEqual(levels.sentiment, 'EXTREME_BEARISH');
});

test('getLevels() without currentPrice returns NEUTRAL (legacy callers)', () => {
  const vp = new VolumeProfileEngine(0.5);
  vp.update(100, 500);
  const levels = vp.getLevels();
  assert.strictEqual(levels.sentiment, 'NEUTRAL');
});

test('addCandle uses typical price (H+L+C)/3 weighted by volume', () => {
  const vp = new VolumeProfileEngine(0.5);
  // tp = (110 + 90 + 100)/3 = 100, vol = 500
  vp.addCandle({ high: 110, low: 90, close: 100, volume: 500 });
  // tp = (102 + 98 + 100)/3 = 100, vol = 100 — same bucket
  vp.addCandle({ high: 102, low: 98, close: 100, volume: 100 });

  const levels = vp.getLevels(100);
  assert.strictEqual(levels.poc, 100);
  assert.strictEqual(levels.totalVolume, 600);
});

test('addCandle ignores zero-volume bars (spot-NIFTY guard)', () => {
  const vp = new VolumeProfileEngine(0.5);
  vp.addCandle({ high: 110, low: 90, close: 100, volume: 0 });
  vp.addCandle({ high: 110, low: 90, close: 100, volume: undefined });

  const levels = vp.getLevels(100);
  assert.strictEqual(levels.poc, null);
  assert.strictEqual(levels.totalVolume, 0);
});
