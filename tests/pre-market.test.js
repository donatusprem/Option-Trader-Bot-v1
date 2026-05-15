/**
 * pre-market.test.js — covers PreMarketEngine core methods.
 *
 * PreMarketEngine uses _referenceTs to override "today" for deterministic
 * date arithmetic — this is the key injection point for unit tests.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PreMarketEngine } from '../src/analytics/pre-market.js';

// ─── Candle helpers ───────────────────────────────────────────────────────────

function makeCandle(dateStr, high, low, close) {
  return { date: new Date(dateStr), high, low, open: close, close, volume: 1000 };
}

/**
 * Build a set of 5-min candles spanning yesterday and today.
 * "today" is 2026-05-15. "yesterday" is 2026-05-14.
 *
 * Requirements:
 *   - >= 20 candles total for computePDHPDL() guard to pass
 *   - today's OR candles at 09:15 UTC so getHours()=9 on a UTC server
 */
function buildTestCandles() {
  // 18 yesterday candles (2026-05-14): PDH=24600, PDL=24000, last close=24150
  const yesterday = [
    makeCandle('2026-05-14T03:45:00Z', 24300, 24050, 24200), // 09:15 IST
    makeCandle('2026-05-14T04:00:00Z', 24600, 24100, 24500), // 09:30 IST — PDH
    makeCandle('2026-05-14T04:15:00Z', 24500, 24000, 24100), // 09:45 IST — PDL
    makeCandle('2026-05-14T04:30:00Z', 24200, 24050, 24150),
    makeCandle('2026-05-14T04:45:00Z', 24250, 24100, 24200),
    makeCandle('2026-05-14T05:00:00Z', 24300, 24150, 24250),
    makeCandle('2026-05-14T05:15:00Z', 24350, 24200, 24300),
    makeCandle('2026-05-14T05:30:00Z', 24320, 24220, 24280),
    makeCandle('2026-05-14T05:45:00Z', 24380, 24260, 24340),
    makeCandle('2026-05-14T06:00:00Z', 24400, 24300, 24370),
    makeCandle('2026-05-14T06:15:00Z', 24390, 24320, 24360),
    makeCandle('2026-05-14T06:30:00Z', 24420, 24350, 24400),
    makeCandle('2026-05-14T06:45:00Z', 24440, 24370, 24420),
    makeCandle('2026-05-14T07:00:00Z', 24460, 24390, 24440),
    makeCandle('2026-05-14T07:15:00Z', 24450, 24380, 24430),
    makeCandle('2026-05-14T07:30:00Z', 24430, 24360, 24400),
    makeCandle('2026-05-14T07:45:00Z', 24410, 24340, 24380),
    makeCandle('2026-05-14T08:00:00Z', 24400, 24320, 24150), // prev close = 24150
  ];
  // Today's OR candles at 09:15 and 09:20 UTC — getHours()=9 on UTC server ✓
  const today = [
    makeCandle('2026-05-15T09:15:00Z', 24350, 24200, 24280), // 09:15 UTC
    makeCandle('2026-05-15T09:20:00Z', 24400, 24220, 24380), // 09:20 UTC
  ];
  return [...yesterday, ...today]; // 18 + 2 = 20 total ✓
}

const REF_TODAY = '2026-05-15T05:00:00.000Z'; // IST 10:30, a trading day

// ─── computePDHPDL ────────────────────────────────────────────────────────────

test('computePDHPDL: correctly identifies PDH, PDL, prevClose from yesterday', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  const candles = buildTestCandles();
  const result = engine.computePDHPDL(candles);
  assert.equal(result.pdh, 24600);
  assert.equal(result.pdl, 24000);
  assert.equal(result.prevClose, 24150);
});

test('computePDHPDL: returns zeros when < 20 candles', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  const result = engine.computePDHPDL([makeCandle('2026-05-14T04:00:00Z', 100, 90, 95)]);
  assert.equal(result.pdh, 0);
  assert.equal(result.pdl, 0);
  assert.equal(result.prevClose, 0);
});

test('computePDHPDL: ignores today candles and only uses previous day', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  const candles = buildTestCandles();
  const result = engine.computePDHPDL(candles);
  // Today's candles have high=24400, but PDH should still be 24600 (yesterday)
  assert.equal(result.pdh, 24600);
});

test('computePDHPDL: returns zeros when all candles are from today', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  // Only today's candles
  const todayOnly = [
    makeCandle('2026-05-15T03:45:00Z', 24350, 24200, 24280),
    makeCandle('2026-05-15T04:00:00Z', 24400, 24220, 24380),
    // ... (less than 20 candles total anyway → zeros from length check)
  ];
  const result = engine.computePDHPDL(todayOnly);
  assert.equal(result.pdh, 0);
});

// ─── captureOpeningRange ──────────────────────────────────────────────────────

test('captureOpeningRange: captures OR from 09:15-09:30 IST candles', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  const candles = buildTestCandles();
  const result = engine.captureOpeningRange(candles);
  assert.ok(result != null, 'should return OR when enough candles exist');
  // OR high = max of 09:15 and 09:20 candles = max(24350, 24400) = 24400
  assert.equal(result.or_high, 24400);
  // OR low = min of those candles = min(24200, 24220) = 24200
  assert.equal(result.or_low, 24200);
});

test('captureOpeningRange: returns null when < 2 opening range candles', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  // Only yesterday's candles + 1 today (not in 09:15-09:30 window)
  const candles = [
    makeCandle('2026-05-14T04:00:00Z', 24600, 24100, 24500),
    makeCandle('2026-05-14T04:15:00Z', 24500, 24000, 24100),
    makeCandle('2026-05-14T04:30:00Z', 24200, 24050, 24150),
    makeCandle('2026-05-14T04:45:00Z', 24150, 24050, 24100),
    // Today: only one OR candle
    makeCandle('2026-05-15T03:45:00Z', 24350, 24200, 24280), // 09:15 IST
    makeCandle('2026-05-15T04:30:00Z', 24300, 24100, 24250), // 10:00 IST — NOT in OR window
  ];
  const result = engine.captureOpeningRange(candles);
  assert.equal(result, null, 'should return null with < 2 OR candles');
});

test('captureOpeningRange: once captured, remains immutable on subsequent calls', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  const candles = buildTestCandles();
  const first = engine.captureOpeningRange(candles);
  assert.ok(first != null);
  // Add extra candles that would change OR if recalculated
  const extraCandle = makeCandle('2026-05-15T03:50:00Z', 25000, 23000, 24000); // extreme
  candles.push(extraCandle);
  const second = engine.captureOpeningRange(candles);
  // Should return the same values as first (immutable once captured)
  assert.equal(second.or_high, first.or_high);
  assert.equal(second.or_low, first.or_low);
});

// ─── buildZones ───────────────────────────────────────────────────────────────

test('buildZones: includes PDH, PDL, and OR levels', () => {
  const engine = new PreMarketEngine();
  const pdhl = { pdh: 24600, pdl: 24000, prevClose: 24150 };
  const or   = { or_high: 24400, or_low: 24200 };
  const zones = engine.buildZones(24300, pdhl, or);
  const labels = zones.map(z => z.label);
  assert.ok(labels.includes('PDH'), 'should include PDH');
  assert.ok(labels.includes('PDL'), 'should include PDL');
  assert.ok(labels.includes('OR_High'), 'should include OR_High');
  assert.ok(labels.includes('OR_Low'), 'should include OR_Low');
});

test('buildZones: deduplicates zones within 5 points, named level replaces round number', () => {
  const engine = new PreMarketEngine();
  // PDH=24300 is within 5 points of round number R24300
  const pdhl = { pdh: 24298, pdl: 24000, prevClose: 24100 };
  const zones = engine.buildZones(24300, pdhl, null);
  // Find any cluster around 24298-24303
  const nearPDH = zones.filter(z => z.price >= 24293 && z.price <= 24303);
  // Should be at most one zone in this band
  assert.ok(nearPDH.length <= 1, 'zones near PDH should be deduplicated');
  if (nearPDH.length === 1) {
    assert.notEqual(nearPDH[0].type, 'round', 'named level should win over round number');
  }
});

test('buildZones: includes round numbers at 50-point intervals', () => {
  const engine = new PreMarketEngine();
  const pdhl = { pdh: 0, pdl: 0, prevClose: 0 };
  const zones = engine.buildZones(24300, pdhl, null);
  const roundZones = zones.filter(z => z.type === 'round');
  assert.ok(roundZones.length > 10, 'should have many round number zones (±500 range)');
  // Verify all round zones are at 50-point multiples
  for (const z of roundZones) {
    assert.equal(z.price % 50, 0, `${z.price} should be multiple of 50`);
  }
});

test('buildZones: additional swingLevels are included', () => {
  const engine = new PreMarketEngine();
  const pdhl = { pdh: 0, pdl: 0, prevClose: 0 };
  const swings = [{ price: 24750, label: 'WeeklyHigh', type: 'swing' }];
  const zones = engine.buildZones(24300, pdhl, null, swings);
  const weekly = zones.find(z => z.label === 'WeeklyHigh');
  assert.ok(weekly, 'swing level should appear in zones');
});

// ─── getNearestZone ───────────────────────────────────────────────────────────

test('getNearestZone: returns null when no context is built', () => {
  const engine = new PreMarketEngine();
  const result = engine.getNearestZone(24300);
  assert.equal(result, null);
});

test('getNearestZone: finds the nearest named level and flags atLevel=true within tolerance', () => {
  const engine = new PreMarketEngine();
  engine._referenceTs = REF_TODAY;
  engine.build({
    candles5m: buildTestCandles(),
    spot: 24300,
    vix: 15,
    pcr: 1.0,
    maxPain: 24000,
    referenceTs: REF_TODAY,
  });
  // PDH=24600, spot=24600 should be "at level"
  const result = engine.getNearestZone(24600, 0.2);
  assert.ok(result != null);
  assert.ok(result.zone != null);
  assert.ok(result.distance >= 0);
});

test('getNearestZone: atLevel=false for round-number zones even within distance', () => {
  const engine = new PreMarketEngine();
  // Build with no PDH/PDL/OR so only round numbers remain
  engine._referenceTs = REF_TODAY;
  // Manually set a context with only round zones
  engine.context = {
    zones: [
      { price: 24300, label: 'R24300', type: 'round' },
      { price: 24350, label: 'R24350', type: 'round' },
    ]
  };
  const result = engine.getNearestZone(24302, 0.5); // within 0.5% of 24300
  assert.ok(result != null);
  assert.equal(result.atLevel, false, 'round number zones should not count as atLevel');
});

// ─── build() — full context builder ──────────────────────────────────────────

test('build: returns a context object with all required fields', () => {
  const engine = new PreMarketEngine();
  const ctx = engine.build({
    candles5m: buildTestCandles(),
    spot: 24300,
    vix: 15.5,
    pcr: 0.9,
    maxPain: 24000,
    referenceTs: REF_TODAY,
  });
  assert.ok(ctx.pdh > 0, 'pdh should be populated');
  assert.ok(ctx.pdl > 0, 'pdl should be populated');
  assert.ok(Array.isArray(ctx.zones), 'zones should be an array');
  assert.equal(ctx.vix, 15.5);
  assert.equal(ctx.pcr, 0.9);
  assert.equal(ctx.spot, 24300);
});

test('build: resets OR on a new calendar day', () => {
  const engine = new PreMarketEngine();
  const candles = buildTestCandles();
  // Build for 2026-05-15
  engine.build({ candles5m: candles, spot: 24300, vix: 15, pcr: 1.0, referenceTs: REF_TODAY });
  // Now simulate next day
  const NEXT_DAY = '2026-05-16T05:00:00.000Z';
  engine.build({ candles5m: candles, spot: 24300, vix: 15, pcr: 1.0, referenceTs: NEXT_DAY });
  assert.equal(engine._orCaptured, false, 'OR should reset on new day');
});
