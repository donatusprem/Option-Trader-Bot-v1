import test from 'node:test';
import assert from 'node:assert';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';

test('_loadFutures returns a Map keyed by ISO timestamp string', () => {
  const eng = new BacktestEngineV5(null, class {});
  const map = eng._loadFutures();
  assert.ok(map instanceof Map);
  assert.ok(map.size > 0, 'futures map should have candles');

  // Pick any key and verify the value is a candle with OHLC + volume
  const firstKey = map.keys().next().value;
  const c = map.get(firstKey);
  assert.ok(typeof c.high === 'number');
  assert.ok(typeof c.low === 'number');
  assert.ok(typeof c.close === 'number');
  assert.ok(c.volume >= 0);
});

test('_loadFutures returns empty Map if file missing', () => {
  const eng = new BacktestEngineV5(null, class {});
  // Monkey-patch path so the file lookup fails
  const orig = eng._futuresPath;
  eng._futuresPath = '/nonexistent/path.json';
  const map = eng._loadFutures();
  assert.ok(map instanceof Map);
  assert.strictEqual(map.size, 0);
  eng._futuresPath = orig;
});

test('V5 run on 1 day of 2022 produces non-zero volume-profile volume', async () => {
  const FakeStrategy = class {
    constructor() { this.setupDetector = { rejectionCounts: {} }; }
    async evaluateIncremental() { return null; }
    setCapital() {}
  };
  const eng = new BacktestEngineV5({ getProfile: () => ({}) }, FakeStrategy);

  const result = await eng.run({
    fromDate: '2022-01-03',
    toDate: '2022-01-03',
    interval: 'minute',
    capital: 100000,
  });

  assert.ok(result.diagnostics && result.diagnostics.vpTotalVolume > 0,
    `expected vpTotalVolume > 0 but got ${result.diagnostics?.vpTotalVolume}`);
});

test('AVWAP gate rejects BUY_CALL when spot is materially below session AVWAP', async () => {
  const SetupDetector = (await import('../src/analytics/setup-detector.js')).default;
  const det = new SetupDetector();

  // Provide an MTF zone (BULL FVG) that spot is inside, so Gate 3 (MTF zone)
  // passes and execution reaches the AVWAP gate at Gate 4.
  const m5Bars = Array.from({ length: 30 }, (_, i) => ({
    open: 17000, high: 17010, low: 16990, close: 17000,
  }));
  const view = {
    m1: [{ close: 17000, high: 17005, low: 16995, open: 17000 }],
    m5: m5Bars, m15: [],
  };
  const structure = {
    htf: { bias: 'BULL', structure: 'TREND_UP' },
    mtf: {
      fvgs: [{ type: 'BULL', low: 16990, high: 17010, formedAt: 0 }],
      orderBlocks: [],
      sweeps: [],
    },
    ltf: { trigger: { direction: 'BUY_CALL', type: 'engulf', invalidation: 16980 } },
  };
  const avwap = {
    session: { vwap: 17100, sd: 5, bands: { upper1: 17105, lower1: 17095, upper2: 17110, lower2: 17090 }, anchoredAt: '2022-01-04T09:15:00Z', anchorPrice: 17050 },
  };

  const result = det.detect({ view, structure, preMarket: {}, vwap: null, smc: null, avwap });
  assert.strictEqual(result.setup, null);
  assert.match(result.reason, /AVWAP/);
});

test('AVWAP gate within basis-tolerance does not reject', async () => {
  const SetupDetector = (await import('../src/analytics/setup-detector.js')).default;
  const det = new SetupDetector();

  // spot 17095, session AVWAP 17100 — diff = 5pt = 0.029% < 0.10% tolerance
  const view = {
    m1: [{ close: 17095, high: 17100, low: 17090, open: 17095 }],
    m5: [], m15: [],
  };
  const structure = {
    htf: { bias: 'BULL', structure: 'TREND_UP' },
    mtf: { fvgs: [], orderBlocks: [], sweeps: [] },
    ltf: { trigger: { direction: 'BUY_CALL', type: 'engulf', invalidation: 17075 } },
  };
  const avwap = {
    session: { vwap: 17100, sd: 3, bands: { upper1: 17103, lower1: 17097, upper2: 17106, lower2: 17094 }, anchoredAt: '...', anchorPrice: 17050 },
  };

  const result = det.detect({ view, structure, preMarket: {}, vwap: null, smc: null, avwap });
  // Should pass the AVWAP gate; will still reject for "MTF no-zone" (no zones), but
  // the rejection reason must NOT be AVWAP.
  if (result.setup === null) {
    assert.doesNotMatch(result.reason || '', /AVWAP/);
  }
});

test('V5 seeds session/pdh/pdl AVWAP anchors after first day rolls', async () => {
  const FakeStrategy = class {
    constructor() { this.setupDetector = { rejectionCounts: {} }; }
    async evaluateIncremental() { return null; }
    setCapital() {}
  };
  const eng = new BacktestEngineV5({ getProfile: () => ({}) }, FakeStrategy);

  // Two-day run: day 1 seeds session only, day 2 also seeds pdh/pdl from
  // day 1's extremes. Diagnostic anchor list at end of run reflects day 2's
  // active set.
  const result = await eng.run({
    fromDate: '2022-01-03',
    toDate: '2022-01-04',
    interval: 'minute',
    capital: 100000,
  });

  const anchors = (result.diagnostics?.avwapAnchors || []).sort();
  assert.deepStrictEqual(anchors, ['pdh', 'pdl', 'session'],
    `expected [pdh, pdl, session] but got ${JSON.stringify(anchors)}`);
});
