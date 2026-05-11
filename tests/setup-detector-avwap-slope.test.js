/**
 * Phase 4 — setup-detector AVWAP slope gate.
 *
 * Pin: when slopePct opposes trade direction by ≥ threshold (1bp/bar), reject.
 * Side check + slope check are independent — a setup that passes side can
 * still be rejected on slope, and vice versa.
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
    mtf: { fvgs: [{ type: 'BEAR', low: 25090, high: 25110 }], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_PUT', type: 'engulf', invalidation: 25115 } },
  };
}

const baseDetectArgs = (spot, structure, smcFvgs, avwap) => ({
  view: buildBullView(spot),
  structure,
  preMarket: { fii_sentiment: 'Neutral' },
  vwap: null,
  smc: { fvgs: smcFvgs, orderBlocks: { bullish: [], bearish: [] }, sweeps: [] },
  avwap,
  strategyParams: { mtfStrictness: 0.5, requireLtfTrigger: true },
  volumeProfile: {},
});

test('slope reject: BUY_CALL when AVWAP falling at 2bp/bar (above threshold)', () => {
  const detector = new SetupDetector();
  // spot above session vwap so side check passes; slope strongly down → must reject on slope
  const result = detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: -0.0002 } } // -2bp/bar
  ));
  assert.equal(result.setup, null, 'must reject');
  assert.match(result.reason, /AVWAP SLOPE.*BUY_CALL.*falling/);
});

test('slope reject: BUY_PUT when AVWAP rising at 2bp/bar', () => {
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    24900,
    buildBearStructure(),
    { bullish: [], bearish: [{ bottom: 25090, top: 25110 }] },
    { session: { vwap: 25000, slopePct: 0.0002 } }
  ));
  assert.equal(result.setup, null, 'must reject');
  assert.match(result.reason, /AVWAP SLOPE.*BUY_PUT.*rising/);
});

test('slope below threshold (0.5bp/bar) is permissive — no slope reject', () => {
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: -0.00005 } } // -0.5bp/bar, below 0.0001 threshold
  ));
  // Either passes or rejects on non-slope grounds
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP SLOPE/, 'sub-threshold slope must not reject');
  }
});

test('aligned slope (BUY_CALL + rising AVWAP) does NOT reject', () => {
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: 0.0003 } } // +3bp/bar aligned with bull
  ));
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP SLOPE/, 'aligned slope must not reject');
  }
});

test('missing slopePct → permissive (early-anchor bars)', () => {
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: null } } // hist < 2 bars
  ));
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP SLOPE/, 'null slope must not reject');
  }
});

test('non-numeric slopePct → permissive', () => {
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: 'NaN' } }
  ));
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP SLOPE/);
  }
});

test('side-conflict still wins over slope (CONFLICT before SLOPE)', () => {
  // Side fails AND slope opposes → reject reason is CONFLICT, not SLOPE.
  // Pins ordering: side check is the earlier short-circuit.
  const detector = new SetupDetector();
  const result = detector.detect(baseDetectArgs(
    24900, // spot below session AVWAP — side conflict for BUY_CALL
    buildBullStructure(),
    { bullish: [{ bottom: 24890, top: 24910 }], bearish: [] },
    { session: { vwap: 25000, slopePct: -0.0003 } }
  ));
  assert.equal(result.setup, null);
  assert.match(result.reason, /AVWAP CONFLICT/);
  assert.doesNotMatch(result.reason, /AVWAP SLOPE/);
});

test('rejection bucketed under AVWAP', () => {
  const detector = new SetupDetector();
  detector.detect(baseDetectArgs(
    25100,
    buildBullStructure(),
    { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] },
    { session: { vwap: 25000, slopePct: -0.0002 } }
  ));
  assert.ok(detector.rejectionCounts.AVWAP >= 1);
});
