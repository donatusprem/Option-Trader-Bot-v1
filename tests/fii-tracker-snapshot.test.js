/**
 * Phase 2 — FII tracker exposes unified getSnapshot().
 *
 * Before Phase 2, src/analytics/fii-scraper.js only had getBias(). The
 * fii-composite consumer ducktyped 3 shapes. This test pins the unified
 * shape and verifies fii-composite consumes it without ducktyping.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import FIISentimentTracker from '../src/analytics/fii-scraper.js';
import FiiCompositeScore from '../src/data-sources/fii-composite.js';

test('FIISentimentTracker.getSnapshot() returns unified shape', () => {
  const t = new FIISentimentTracker();
  // Force a known internal state without hitting NSE
  t.fiiData = { longRatio: 0.7, netBuy: 1500, lastUpdated: '2026-05-09', source: 'unit-test' };
  t.currentBias = 'Bullish';
  const snap = t.getSnapshot();
  assert.equal(snap.ratio, 0.7);
  assert.equal(snap.netBuy, 1500);
  assert.equal(snap.bias, 'Bullish');
  assert.equal(snap.source, 'unit-test');
  assert.equal(snap.ts, '2026-05-09');
});

test('FiiCompositeScore consumes getSnapshot() from FIISentimentTracker', () => {
  const t = new FIISentimentTracker();
  t.fiiData = { longRatio: 0.9, netBuy: 0, lastUpdated: null, source: 'test' };
  t.currentBias = 'Strongly Bullish';
  const f = new FiiCompositeScore({ fiiTracker: t });
  const snap = f.compute();
  // ratio 0.9 → fiiScore = (0.9 - 0.5) * 2 = 0.8
  assert.equal(snap.components.fiiScore, 0.8);
});
