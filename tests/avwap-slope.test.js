/**
 * Phase 4 — AVWAP slope. Engine maintains a small vwap history per anchor
 * and exposes per-bar slope + slopePct so setup-detector can gate trades on
 * trend direction (not just side).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { AVWAPEngine } from '../src/indicators/avwap.js';

const bar = (t, price, vol = 100) => ({
  date: `2026-04-30T09:${String(15 + t).padStart(2, '0')}:00.000Z`,
  high: price + 1, low: price - 1, close: price, volume: vol,
});

test('slope null when only one bar in history', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  const s = eng.snapshot();
  assert.equal(s.session.slope, null);
  assert.equal(s.session.slopePct, null);
  assert.equal(s.session.histLen, 1);
});

test('slope positive when AVWAP rising', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  // Each bar pulls vwap up since price > current vwap
  for (let i = 1; i <= 5; i++) eng.update(bar(i, 100 + i * 2, 100));
  const s = eng.snapshot();
  assert.ok(s.session.slope > 0, 'slope should be positive on rising AVWAP');
  assert.ok(s.session.slopePct > 0);
});

test('slope negative when AVWAP falling', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  for (let i = 1; i <= 5; i++) eng.update(bar(i, 100 - i * 2, 100));
  const s = eng.snapshot();
  assert.ok(s.session.slope < 0, 'slope should be negative on falling AVWAP');
  assert.ok(s.session.slopePct < 0);
});

test('slope ≈ 0 on flat price action', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  for (let i = 1; i <= 5; i++) eng.update(bar(i, 100, 100));
  const s = eng.snapshot();
  // Each successive update at same price drives vwap to that exact level.
  // After 5 bars at 100 vwap is 100 throughout history → slope 0.
  assert.equal(s.session.slope, 0);
  assert.equal(s.session.slopePct, 0);
});

test('history caps at 10 bars (ring buffer)', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  for (let i = 1; i <= 20; i++) eng.update(bar(i, 100 + i, 100));
  const s = eng.snapshot();
  assert.equal(s.session.histLen, 10);
  assert.ok(s.session.slope > 0);
});

test('zero-volume bars do not enter slope history', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('session', bar(0, 100));
  // 4 zero-vol bars in between — must be skipped
  for (let i = 1; i <= 4; i++) eng.update({ ...bar(i, 999), volume: 0 });
  const s = eng.snapshot();
  assert.equal(s.session.histLen, 1, 'zero-vol bars must not advance history');
  assert.equal(s.session.slope, null);
});

test('multi-anchor: each anchor has independent slope', () => {
  const eng = new AVWAPEngine();
  eng.addAnchor('a', bar(0, 100));
  for (let i = 1; i <= 4; i++) eng.update(bar(i, 100 + i * 5, 100));
  // anchor 'b' starts mid-stream — should have shorter history
  eng.addAnchor('b', bar(5, 120));
  eng.update(bar(6, 121, 100));
  const s = eng.snapshot();
  assert.ok(s.a.histLen >= s.b.histLen, 'a started earlier; longer history');
  assert.ok(s.a.slope > 0);
});
