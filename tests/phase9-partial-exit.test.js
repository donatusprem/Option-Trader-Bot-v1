/**
 * Phase 9.1 — Tests: VP EXTREME Zone Gate + Partial Exit + Futures Candle Wire
 */

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';

// ─────────────────────────────────────────────────────────────
// Setup Detector — VP EXTREME Zone Gate
// ─────────────────────────────────────────────────────────────
import { SetupDetector } from '../src/analytics/setup-detector.js';

function makeFakeStructure(direction = 'BULL') {
  return {
    htf: {
      bias: direction, structure: 'TRENDING', lastBoS: null, rangeBias: null,
      rangeHigh: null, rangeLow: null,
      nextOpposingHigh: direction === 'BULL' ? 25000 : null,
      nextOpposingLow: direction === 'BEAR' ? 23000 : null,
    },
    mtf: {
      fvgs: direction === 'BULL'
        ? [{ type: 'BULL', bottom: 23950, top: 23960, formedAt: null }]
        : [{ type: 'BEAR', bottom: 24040, top: 24050, formedAt: null }],
      orderBlocks: [],
      sweeps: [],
    },
    ltf: {
      trigger: {
        type: 'ENGULFING',
        direction: direction === 'BULL' ? 'BUY_CALL' : 'BUY_PUT',
        invalidation: null,
      },
    },
  };
}

function makeView(spot = 24000) {
  return {
    m1: [{ close: spot }],
    m5: [{ close: spot }],
    probability: { directionalProbability: 0.75, confidence: 0.7 },
  };
}

function makePreMarket() {
  return {
    fii_sentiment: 'Neutral', memoryBonus: 0, fiiComposite: null,
  };
}

describe('SetupDetector — VP EXTREME Zone Gate (Phase 9.1)', () => {
  let detector;

  beforeEach(() => { detector = new SetupDetector(); });

  it('PASSES when spot is inside VA (between VAL and VAH)', () => {
    const result = detector.detect({
      view: makeView(24000),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.notEqual(result?.setup, null, 'Should pass inside VA');
  });

  it('PASSES when spot is exactly at VAH edge (within buffer)', () => {
    const result = detector.detect({
      view: makeView(24100),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.notEqual(result?.setup, null, 'Should pass at VAH edge');
  });

  it('PASSES when spot is exactly at VAL edge (within buffer)', () => {
    const result = detector.detect({
      view: makeView(23900),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.notEqual(result?.setup, null, 'Should pass at VAL edge');
  });

  it('REJECTS when spot is above VAH + buffer (EXTREME BULL zone)', () => {
    const result = detector.detect({
      view: makeView(24200),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.equal(result?.setup, null, 'Should reject above VAH+buffer');
  });

  it('REJECTS when spot is below VAL - buffer (EXTREME BEAR zone)', () => {
    const result = detector.detect({
      view: makeView(23800),
      structure: makeFakeStructure('BEAR'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.equal(result?.setup, null, 'Should reject below VAL-buffer');
  });

  it('PERMISSIVE when volumeProfile is null (no VP data)', () => {
    const result = detector.detect({
      view: makeView(30000),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: null,
      strategyParams: {},
    });
    assert.notEqual(result?.setup, null, 'Should be permissive when no VP data');
  });

  it('PERMISSIVE when only POC is available (no VAH/VAL)', () => {
    const result = detector.detect({
      view: makeView(24000),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000 },
      strategyParams: {},
    });
    assert.notEqual(result?.setup, null, 'Should pass with POC-only data');
  });

  it('buffer is proportional to VA range (wider VA = wider buffer)', () => {
    // VAH - VAL = 200pt range → buffer = 200 * 0.005 = 1pt
    // upperEdge = 24100 + 1 = 24101
    // Spot at 24100 (= VAH) should PASS (at the edge)
    // Spot at 24102 should REJECT (> upperEdge)
    const upperEdge = 24101;

    const resultPass = detector.detect({
      view: makeView(upperEdge - 1),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.notEqual(resultPass?.setup, null, `Should pass at VAH (spot=${upperEdge - 1})`);

    const resultFail = detector.detect({
      view: makeView(upperEdge + 1),
      structure: makeFakeStructure('BULL'),
      preMarket: makePreMarket(),
      volumeProfile: { poc: 24000, vah: 24100, val: 23900 },
      strategyParams: {},
    });
    assert.equal(resultFail?.setup, null, `Should reject outside buffer (spot=${upperEdge + 1})`);
  });
});

// ─────────────────────────────────────────────────────────────
// Exit Rules — Partial Exit
// ─────────────────────────────────────────────────────────────
import { applyPartialExit, partitionTrade } from '../src/execution/exit-rules.js';

describe('applyPartialExit (Phase 9.1)', () => {
  it('does not fire before profit threshold', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 110, lots: 2,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    const result = applyPartialExit(trade, 113, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.equal(result, null, '13% profit < 15% threshold → no fire');
  });

  it('fires at exactly the profit threshold', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 115, lots: 2,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    const result = applyPartialExit(trade, 115, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.notEqual(result, null, '15% profit >= threshold → should fire');
    assert.equal(result.partialLots, 1, 'ceil(2 × 0.5) = 1 lot');
    assert.equal(result.remainingLots, 1, '2 - 1 = 1 remaining');
  });

  it('fires when highWaterMark is used as the peak reference', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 118, lots: 4,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    // LTP has come off from HWM but HWM is above threshold
    const result = applyPartialExit(trade, 116, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.notEqual(result, null, 'Uses HWM peak (18%) > 15% → fires');
    assert.equal(result.partialLots, 2, 'ceil(4 × 0.5) = 2 lots');
  });

  it('returns null when lots < 2 (cannot split)', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 120, lots: 1,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    const result = applyPartialExit(trade, 120, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.equal(result, null, '1 lot cannot split → no partial exit');
  });

  it('idempotent: second call returns null after _partialExitFired set', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 120, lots: 4,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
      _partialExitFired: true,
    };
    const result = applyPartialExit(trade, 120, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.equal(result, null, 'Already fired → no second fire');
  });

  it('tightens trailing stop on activation', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 120, lots: 2,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    applyPartialExit(trade, 120, {
      profitThresholdPct: 15, partialFraction: 0.5, tightenTrailToPct: 5,
    });
    assert.ok(trade.trailingStop <= 5, `Trail tightened from 10 to ≤ 5, got ${trade.trailingStop}`);
  });

  it('uses config defaults when opts missing', () => {
    const trade = {
      entryPrice: 100, highWaterMark: 120, lots: 2,
      lotSize: 75, trailingActivationPct: 20, trailingStop: 10,
    };
    const result = applyPartialExit(trade, 120, {});
    assert.notEqual(result, null, 'Should use defaults');
    assert.equal(result.partialLots, 1, 'ceil(2 × 0.5) = 1 with default fraction');
  });
});

describe('partitionTrade (Phase 9.1)', () => {
  it('splits a 2-lot trade: 1 lot closed, 1 lot remains', () => {
    const trade = {
      id: 'T001', symbol: 'NFO:NIFTY24200CE', entryPrice: 100,
      lots: 2, lotSize: 75, quantity: 150, totalCost: 15000,
      optionType: 'CE', strike: 24200, status: 'OPEN',
      highWaterMark: 120, trailingActivationPct: 20, trailingStop: 10,
    };
    const { primary, secondary } = partitionTrade(trade, 1, 120, 'partial-exit');

    assert.equal(primary.lots, 1, 'Primary has 1 remaining lot');
    assert.equal(primary.quantity, 75, 'Primary quantity = 1 lot × 75');
    assert.equal(primary._partialExitCompleted, true, 'Primary flagged complete');
    assert.equal(secondary.lots, 1, 'Secondary has 1 closed lot');
    assert.equal(secondary.status, 'CLOSED', 'Secondary status = CLOSED');
    assert.equal(secondary.exit.reason, 'partial-exit', 'Secondary reason recorded');
    assert.equal(secondary.exit.partial, true, 'Secondary flagged as partial exit');
    assert.ok(secondary.exit.pnl > 0, 'Secondary has positive P&L');
  });

  it('splits a 3-lot trade: ceil(3×0.5)=2 closed, 1 remains', () => {
    const trade = {
      id: 'T002', symbol: 'NFO:NIFTY24000PE', entryPrice: 80,
      lots: 3, lotSize: 75, quantity: 225, totalCost: 18000,
      optionType: 'PE', strike: 24000, status: 'OPEN',
    };
    const { primary, secondary } = partitionTrade(trade, 2, 100, 'partial-exit');

    assert.equal(primary.lots, 1, 'Primary has 1 remaining lot');
    assert.equal(secondary.lots, 2, 'Secondary has 2 closed lots');
    assert.equal(secondary.exit.pnl, +(100 - 80) * 2 * 75, 'Secondary PnL = (exit-entry) × 2lots × 75');
  });
});

// ─────────────────────────────────────────────────────────────
// MarketDataEngine — Futures Candle Aggregation
// ─────────────────────────────────────────────────────────────
import { MarketDataEngine } from '../src/core/market-data.js';

describe('MarketDataEngine — Futures Candle Aggregation (Phase 9.1)', () => {
  it('builds futures candle from ticks', () => {
    const engine = new MarketDataEngine(null, null);

    engine._updateFuturesCandle(24000, 5000, new Date('2026-05-12T03:46:00Z').getTime());
    engine._updateFuturesCandle(24010, 1000, new Date('2026-05-12T03:46:30Z').getTime());
    engine._updateFuturesCandle(24005, 800, new Date('2026-05-12T03:46:45Z').getTime());

    const c = engine.data.currentFuturesCandle;
    assert.equal(c.open, 24000, 'Open = first price');
    assert.equal(c.high, 24010, 'High = max price');
    assert.equal(c.low, 24000, 'Low = first price');
    assert.equal(c.close, 24005, 'Close = last price');
    assert.ok(c.volume > 0, 'Volume aggregated');
  });

  it('closes previous candle and starts new one at minute boundary', () => {
    const engine = new MarketDataEngine(null, null);
    engine.data.candlesFutures1m = [];

    engine._updateFuturesCandle(24000, 1000, new Date('2026-05-12T03:46:00Z').getTime());
    engine._updateFuturesCandle(24005, 500, new Date('2026-05-12T03:46:59Z').getTime());

    // Same minute — should update
    assert.equal(engine.data.currentFuturesCandle.close, 24005);

    // New minute — closes previous
    engine._updateFuturesCandle(24100, 2000, new Date('2026-05-12T03:47:01Z').getTime());
    assert.equal(engine.data.candlesFutures1m.length, 1, 'Previous candle closed and stored');
    assert.equal(engine.data.candlesFutures1m[0].close, 24005, 'Stored candle has previous close');
    assert.equal(engine.data.currentFuturesCandle.open, 24100, 'New candle starts with new open');
  });

  it('caps futures candle history at 500', () => {
    const engine = new MarketDataEngine(null, null);
    engine.data.candlesFutures1m = [];

    for (let i = 0; i < 505; i++) {
      const minute = new Date(1700000000000 + i * 60000).setSeconds(0, 0);
      engine._updateFuturesCandle(24000 + i, 100, minute);
    }

    assert.equal(engine.data.candlesFutures1m.length, 500, 'Capped at 500');
    assert.ok(engine.data.currentFuturesCandle, 'Current forming candle exists');
  });
});
