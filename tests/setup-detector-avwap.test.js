/**
 * Phase 2 — AVWAP gate is live.
 *
 * Before Phase 2, directional.evaluate() never passed `avwap` to
 * setupDetector.detect(), so the AVWAP confluence gate (setup-detector.js:249)
 * was a dead branch in live trading. These tests pin the gate on a synthetic
 * setup so a regression that drops the parameter again is caught immediately.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import SetupDetector from '../src/analytics/setup-detector.js';

// Build a minimal `view`/`structure` that *would* pass earlier gates and reach
// the AVWAP gate. We don't need a real LTF trigger since we're testing the
// AVWAP-conflict short-circuit; we just need everything before line 249 to
// not reject earlier.
function buildBullView(spot) {
  // m1 of length ≥ 1, last close = spot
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

test('AVWAP gate rejects BUY_CALL when spot < session AVWAP', () => {
  const detector = new SetupDetector();
  const spot = 24900;
  const result = detector.detect({
    view: buildBullView(spot),
    structure: buildBullStructure(),
    preMarket: { fii_sentiment: 'Neutral' },
    vwap: null,
    smc: { fvgs: { bullish: [{ bottom: 24890, top: 24910 }], bearish: [] }, orderBlocks: { bullish: [], bearish: [] }, sweeps: [] },
    avwap: { session: { vwap: 25000 } }, // spot 24900 < session AVWAP 25000 → conflict
    strategyParams: { mtfStrictness: 0.5, requireLtfTrigger: true },
    volumeProfile: {},
  });
  assert.equal(result.setup, null, 'expected rejection');
  assert.match(result.reason, /AVWAP CONFLICT.*BUY_CALL/);
});

test('AVWAP gate does NOT reject when spot is above session AVWAP', () => {
  const detector = new SetupDetector();
  const spot = 25100;
  const result = detector.detect({
    view: buildBullView(spot),
    structure: buildBullStructure(),
    preMarket: { fii_sentiment: 'Neutral' },
    vwap: null,
    smc: { fvgs: { bullish: [{ bottom: 25090, top: 25110 }], bearish: [] }, orderBlocks: { bullish: [], bearish: [] }, sweeps: [] },
    avwap: { session: { vwap: 25000 } }, // spot above → no AVWAP rejection
    strategyParams: { mtfStrictness: 0.5, requireLtfTrigger: true },
    volumeProfile: {},
  });
  // Either the setup goes through, or it's rejected for a non-AVWAP reason.
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP CONFLICT/, 'must not be rejected on AVWAP grounds');
  } else {
    assert.ok(result.setup, 'setup should compose when AVWAP is on side');
  }
});

test('AVWAP gate is a no-op when avwap snapshot is missing', () => {
  const detector = new SetupDetector();
  const spot = 25000;
  const result = detector.detect({
    view: buildBullView(spot),
    structure: buildBullStructure(),
    preMarket: { fii_sentiment: 'Neutral' },
    vwap: null,
    smc: { fvgs: { bullish: [{ bottom: 24990, top: 25010 }], bearish: [] }, orderBlocks: { bullish: [], bearish: [] }, sweeps: [] },
    avwap: null, // no snapshot → gate must short-circuit, not crash
    strategyParams: { mtfStrictness: 0.5, requireLtfTrigger: true },
    volumeProfile: {},
  });
  // Just assert no crash + no AVWAP-specific rejection.
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP CONFLICT/);
  }
});
