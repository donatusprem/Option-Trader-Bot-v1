/**
 * Phase 3.5 — BacktestFeatureBundle + WFA wiring contract tests.
 *
 * Pins:
 *  1. BacktestFeatureBundle.compute({fii}) returns the right shape and weights
 *  2. MacroFeatureBundle (live) now exposes compute() alias for getBundle()
 *  3. backtest-v5._runStandard call site shape: passes {fii, barDate} ctx
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BacktestFeatureBundle } from '../src/analytics/backtest-feature-bundle.js';
import MacroFeatureBundle from '../src/data-sources/feature-bundle.js';

test('BacktestFeatureBundle: derives composite from fii.ratio (mid → 0)', () => {
  const b = new BacktestFeatureBundle();
  const out = b.compute({ fii: { ratio: 0.5 } });
  assert.equal(out.fiiComposite.score, 0);
  assert.equal(out.fiiComposite.components.fiiScore, 0);
  // Other surfaces null in WFA (no historical replay)
  assert.equal(out.giftNifty, null);
  assert.equal(out.usdInr, null);
});

test('BacktestFeatureBundle: bullish ratio → positive score, bounded ≤ 0.3', () => {
  const b = new BacktestFeatureBundle();
  const strong = b.compute({ fii: { ratio: 1.0 } }); // most bullish possible
  assert.equal(strong.fiiComposite.score, 0.3); // 0.30 * 1.0
  assert.equal(strong.fiiComposite.components.fiiScore, 1);
});

test('BacktestFeatureBundle: bearish ratio → negative score, bounded ≥ -0.3', () => {
  const b = new BacktestFeatureBundle();
  const weak = b.compute({ fii: { ratio: 0.0 } });
  assert.equal(weak.fiiComposite.score, -0.3);
  assert.equal(weak.fiiComposite.components.fiiScore, -1);
});

test('BacktestFeatureBundle: hard-reject band (|score|≥0.5) is unreachable from fii alone', () => {
  // Property: even with the most extreme legal ratios, |score| ≤ 0.3 < 0.5.
  // This guarantees WFA cannot trip COMPOSITE CONFLICT hard rejects from this
  // synthetic bundle — preserving WFA / live comparability on the gate side.
  const b = new BacktestFeatureBundle();
  for (const ratio of [0, 0.1, 0.5, 0.9, 1.0]) {
    const s = b.compute({ fii: { ratio } }).fiiComposite.score;
    assert.ok(Math.abs(s) <= 0.3, `score ${s} out of band for ratio ${ratio}`);
    assert.ok(Math.abs(s) < 0.5, `score ${s} would trigger hard reject`);
  }
});

test('BacktestFeatureBundle: mild alignment band (|score|≥0.2) reachable on lopsided days', () => {
  const b = new BacktestFeatureBundle();
  // ratio 0.85 → fiiScore = 0.7 → score = 0.21 → in mild band
  const s = b.compute({ fii: { ratio: 0.85 } }).fiiComposite.score;
  assert.ok(s >= 0.2);
});

test('BacktestFeatureBundle: returns null composite for missing/invalid fii', () => {
  const b = new BacktestFeatureBundle();
  assert.equal(b.compute({}).fiiComposite, null);
  assert.equal(b.compute().fiiComposite, null);
  assert.equal(b.compute({ fii: null }).fiiComposite, null);
  assert.equal(b.compute({ fii: { ratio: 'bad' } }).fiiComposite, null);
  assert.equal(b.compute({ fii: { ratio: NaN } }).fiiComposite, null);
});

test('BacktestFeatureBundle: getBundle is parity alias for compute', () => {
  const b = new BacktestFeatureBundle();
  const ctx = { fii: { ratio: 0.7 } };
  assert.deepEqual(b.getBundle(ctx), b.compute(ctx));
});

// ─────────────────────────────────────────────────────────────────────────
// Live MacroFeatureBundle.compute() alias — fixes Phase 2/3 silent bug
// ─────────────────────────────────────────────────────────────────────────

test('MacroFeatureBundle: compute() exists and matches getBundle() shape', () => {
  // Pre-3.5 bug: src/index.js + backtest-v5.js called .compute() but only
  // .getBundle() existed. Optional chaining masked it as undefined.
  const stub = (snap) => ({ getSnapshot: () => snap });
  const b = new MacroFeatureBundle({
    giftNifty: stub({ last: 25100, bias: 'BULL' }),
    fiiComposite: { compute: () => ({ score: 0.42 }) },
  });
  assert.equal(typeof b.compute, 'function');
  const c = b.compute();
  assert.equal(c.giftNifty.bias, 'BULL');
  assert.equal(c.fiiComposite.score, 0.42);
  // Parity with getBundle
  assert.deepEqual(c, b.getBundle());
});

test('MacroFeatureBundle: compute() ignores extra ctx args (live API loose contract)', () => {
  // Backtest engine passes {fii, barDate} ctx; live bundle ignores it. Make
  // sure the live API stays loose so WFA wiring change doesn't break live.
  const b = new MacroFeatureBundle({});
  const a = b.compute();
  const withCtx = b.compute({ fii: { ratio: 0.7 }, barDate: '2026-01-01' });
  assert.deepEqual(a, withCtx);
});
