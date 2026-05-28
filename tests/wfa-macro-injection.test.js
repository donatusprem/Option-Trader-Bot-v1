/**
 * Phase 2 — BacktestEngineV5 accepts an optional featureBundle.
 *
 * The WFA driver should be able to inject a macro feature bundle so backtests
 * see the same composite score live trading sees. The strategy is unchanged
 * for v5.0; we just verify the engine accepts the bundle without breaking
 * existing callers and exposes it on the instance.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';

test('BacktestEngineV5 constructor accepts featureBundle option', () => {
  const stubBundle = { compute: () => ({ fiiComposite: { score: 0.7 } }) };
  class StubStrategy { constructor() {} }
  const engine = new BacktestEngineV5(null, StubStrategy, { featureBundle: stubBundle });
  assert.equal(engine.featureBundle, stubBundle);
  assert.equal(typeof engine.featureBundle.compute, 'function');
  assert.equal(engine.featureBundle.compute().fiiComposite.score, 0.7);
});

test('BacktestEngineV5 constructor without opts has null featureBundle (backward compat)', () => {
  class StubStrategy { constructor() {} }
  const engine = new BacktestEngineV5(null, StubStrategy);
  assert.equal(engine.featureBundle, null);
});

test('BacktestEngineV5: stub bundle compute() yields expected score path', () => {
  // Sanity test: the wiring used inside _runStandard merges compositeScore into fii.
  // Mirror that logic here so the contract is locked.
  const bundle = { compute: () => ({ fiiComposite: { score: -0.3 } }) };
  const fii = { sentiment: 'Neutral', ratio: 0.5 };
  const macro = bundle.compute();
  if (macro?.fiiComposite) fii.compositeScore = macro.fiiComposite.score;
  assert.equal(fii.compositeScore, -0.3);
});

// Phase 3: end-to-end propagation. fii.compositeScore set by the engine
// must travel through directional._fiiCompositeFromFii into the shape
// setup-detector reads.
test('Phase 3: engine-injected fii.compositeScore packs into setup-detector shape', async () => {
  const { _fiiCompositeFromFii } = await import('../src/strategies/directional.js');
  const fii = { sentiment: 'Neutral', ratio: 0.5, compositeScore: 0.55 };
  const packed = _fiiCompositeFromFii(fii);
  assert.equal(packed.score, 0.55);
  assert.equal(packed.bias, 'Strongly Bullish');
});

test('Phase 3: missing compositeScore packs to null (no-op for setup-detector)', async () => {
  const { _fiiCompositeFromFii } = await import('../src/strategies/directional.js');
  assert.equal(_fiiCompositeFromFii({ sentiment: 'Neutral' }), null);
  assert.equal(_fiiCompositeFromFii(null), null);
  assert.equal(_fiiCompositeFromFii({ compositeScore: 'not-a-number' }), null);
});

test('Phase 7.0: static precomputeState correctly tracks rollover and injects fii.compositeScore', async () => {
  const stubBundle = {
    compute: ({ fii, barDate, dayOpen, prevDayClose }) => {
      if (barDate === '2024-05-24') return { fiiComposite: { score: 0.12 } };
      if (barDate === '2024-05-27') return { fiiComposite: { score: 0.34 } };
      return { fiiComposite: { score: 0.56 } };
    }
  };

  const minuteData = [
    { date: new Date('2024-05-24T09:15:00Z'), open: 22000, high: 22050, low: 21990, close: 22010, volume: 1000 },
    { date: new Date('2024-05-24T09:16:00Z'), open: 22010, high: 22020, low: 22000, close: 22005, volume: 1000 },
    { date: new Date('2024-05-27T09:15:00Z'), open: 22100, high: 22150, low: 22090, close: 22120, volume: 1000 },
  ];

  const vixHistory = {};
  const fiiHistory = {};
  const dailyData = [];

  const states = await BacktestEngineV5.precomputeState(
    minuteData,
    vixHistory,
    fiiHistory,
    dailyData,
    { featureBundle: stubBundle }
  );

  assert.equal(states.length, 3);
  assert.equal(states[0].fii.compositeScore, 0.12);
  assert.equal(states[1].fii.compositeScore, 0.12);
  assert.equal(states[2].fii.compositeScore, 0.34);
});

