/**
 * Phase 3 — Macro Composite reaches setup-detector and gates / scores trades.
 *
 * Before Phase 3, fii.compositeScore was set by the backtest macro injection
 * (backtest-v5.js:257) but evaluateIncremental built preMarket with only
 * `fii?.sentiment`, so the score was dropped before detect() saw it.
 *
 * These tests pin:
 *   1. Strong contradiction (|score| ≥ 0.5 against direction) → hard reject.
 *   2. Strong alignment → +1.0 confluence bonus visible in diagnostics.
 *   3. Mild alignment   → +0.5 bonus.
 *   4. No composite supplied → behaviour unchanged from Phase 2 baseline.
 *   5. Mild contradiction → no reject, no bonus.
 *   6. BEAR direction symmetry.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import SetupDetector from '../src/analytics/setup-detector.js';

function buildBullView(spot) {
  const m1 = Array.from({ length: 30 }, (_, i) => ({
    date: new Date(2026, 0, 1, 9, 15 + i),
    open: spot, high: spot + 1, low: spot - 1, close: spot, volume: 100,
  }));
  const m5 = Array.from({ length: 20 }, (_, i) => ({
    date: new Date(2026, 0, 1, 9, 15 + i * 5),
    open: spot, high: spot + 5, low: spot - 5, close: spot, volume: 500,
  }));
  return { m1, m5, m15: m5 };
}

function buildBullStructure() {
  return {
    htf: { bias: 'BULL', structure: 'UP', lastBoS: null, rangeBias: 'NONE' },
    mtf: { fvgs: [{ type: 'BULL', low: 24990, high: 25010 }], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_CALL', type: 'engulf', invalidation: 24985 } },
  };
}

function buildBearStructure() {
  return {
    htf: { bias: 'BEAR', structure: 'DOWN', lastBoS: null, rangeBias: 'NONE' },
    mtf: { fvgs: [{ type: 'BEAR', low: 24990, high: 25010 }], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_PUT', type: 'engulf', invalidation: 25015 } },
  };
}

const baseSmcBull = {
  fvgs: { bullish: [{ bottom: 24990, top: 25010 }], bearish: [] },
  orderBlocks: { bullish: [], bearish: [] },
  sweeps: [],
};
const baseSmcBear = {
  fvgs: { bullish: [], bearish: [{ bottom: 24990, top: 25010 }] },
  orderBlocks: { bullish: [], bearish: [] },
  sweeps: [],
};

const STRATEGY_PARAMS = { mtfStrictness: 0.5, requireLtfTrigger: true };

function runBull({ compositeScore, spot = 25000 }) {
  const detector = new SetupDetector();
  return {
    detector,
    result: detector.detect({
      view: buildBullView(spot),
      structure: buildBullStructure(),
      preMarket: compositeScore !== undefined
        ? { fii_sentiment: 'Neutral', fiiComposite: { score: compositeScore } }
        : { fii_sentiment: 'Neutral' },
      vwap: null,
      smc: baseSmcBull,
      avwap: null,
      strategyParams: STRATEGY_PARAMS,
      volumeProfile: {},
    }),
  };
}

function runBear({ compositeScore, spot = 25000 }) {
  const detector = new SetupDetector();
  return {
    detector,
    result: detector.detect({
      view: buildBullView(spot),
      structure: buildBearStructure(),
      preMarket: compositeScore !== undefined
        ? { fii_sentiment: 'Neutral', fiiComposite: { score: compositeScore } }
        : { fii_sentiment: 'Neutral' },
      vwap: null,
      smc: baseSmcBear,
      avwap: null,
      strategyParams: STRATEGY_PARAMS,
      volumeProfile: {},
    }),
  };
}

test('composite ≤ -0.5 against BUY_CALL → hard reject', () => {
  const { result, detector } = runBull({ compositeScore: -0.6 });
  assert.equal(result.setup, null, 'expected rejection');
  assert.match(result.reason, /COMPOSITE CONFLICT.*BUY_CALL.*strongly-bearish/);
  assert.ok(detector.rejectionCounts.COMPOSITE >= 1, 'rejection bucketed under COMPOSITE');
});

test('composite ≥ +0.5 against BUY_PUT → hard reject', () => {
  const { result, detector } = runBear({ compositeScore: 0.6 });
  assert.equal(result.setup, null, 'expected rejection');
  assert.match(result.reason, /COMPOSITE CONFLICT.*BUY_PUT.*strongly-bullish/);
  assert.ok(detector.rejectionCounts.COMPOSITE >= 1, 'rejection bucketed under COMPOSITE');
});

test('composite +0.5 aligned with BUY_CALL → +1.0 bonus in diagnostics', () => {
  const { result } = runBull({ compositeScore: 0.5 });
  assert.ok(result.setup, 'setup should compose');
  assert.equal(result.diagnostics.compositeBonus, 1, 'expected full bonus');
  assert.equal(result.diagnostics.fiiComposite.score, 0.5);
  assert.equal(result.diagnostics.fiiComposite.bias, 'Strongly Bullish');
});

test('composite +0.3 aligned with BUY_CALL → +0.5 mild bonus', () => {
  const { result } = runBull({ compositeScore: 0.3 });
  assert.ok(result.setup, 'setup should compose');
  assert.equal(result.diagnostics.compositeBonus, 0.5);
  assert.equal(result.diagnostics.fiiComposite.bias, 'Bullish');
});

test('composite undefined → behaviour matches Phase 2 baseline (no bonus, no rejection)', () => {
  const { result } = runBull({}); // compositeScore intentionally omitted
  // setup may pass or fail other gates, but composite path must be inert.
  if (result.setup) {
    assert.equal(result.diagnostics.compositeBonus, 0);
    assert.equal(result.diagnostics.fiiComposite, null);
  } else {
    assert.doesNotMatch(result.reason || '', /COMPOSITE CONFLICT/);
  }
});

test('mild contradiction (-0.3 vs BUY_CALL) → no reject, no bonus', () => {
  const { result } = runBull({ compositeScore: -0.3 });
  if (result.setup) {
    assert.equal(result.diagnostics.compositeBonus, 0, 'no bonus for mild contradiction');
    assert.equal(result.diagnostics.fiiComposite.score, -0.3);
  } else {
    assert.doesNotMatch(result.reason || '', /COMPOSITE CONFLICT/, 'must not reject on mild composite');
  }
});

test('BUY_PUT symmetry: composite -0.5 → +1.0 bonus', () => {
  const { result } = runBear({ compositeScore: -0.5 });
  assert.ok(result.setup, 'BEAR setup should compose');
  assert.equal(result.diagnostics.compositeBonus, 1);
  assert.equal(result.diagnostics.fiiComposite.bias, 'Strongly Bearish');
});
