import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DirectionalStrategy } from '../src/strategies/directional.js';

// ── helpers ──────────────────────────────────────────────────────────────
function mkView(closes) {
  const m5 = closes.map((c, i) => ({
    open: c, high: c + 2, low: c - 2, close: c, volume: 0,
    date: new Date(Date.UTC(2026, 4, 22, 4, i * 5)),
  }));
  return { m5, m15: [], m1: [] };
}
function strat(cfg) {
  return new DirectionalStrategy({}, { data: {} }, cfg);
}
const baseCfg = () => ({
  indicators: {
    supertrend: { period: 10, multiplier: 2 },
    smc: { swingLength: 3, fvgMinSize: 5, atrPeriod: 14 },
    atr: { period: 14 },
  },
  regimeSupertrend: {
    enabled: true,
    CHOP: { period: 10, multiplier: 3 },
    VOLATILE: { period: 14, multiplier: 3 },
    QUIET: { period: 7, multiplier: 2 },
  },
  metaFilter: { enabled: false },
});

const trendUp = mkView(Array.from({ length: 25 }, (_, i) => 23000 + i * 5));   // ER ≈ 1.0
const choppy = mkView(Array.from({ length: 25 }, (_, i) => 23000 + (i % 2 ? 8 : 0))); // ER ≈ 0

// ── classifier ───────────────────────────────────────────────────────────
test('VOLATILE when VIX >= 20', () => {
  const s = strat(baseCfg());
  assert.equal(s._classifySimpleRegime(trendUp, 22), 'VOLATILE');
});

test('TREND when efficiency ratio >= 0.35 and not high-vol', () => {
  const s = strat(baseCfg());
  assert.equal(s._classifySimpleRegime(trendUp, 15), 'TREND');
});

test('QUIET when VIX < 12 and not trending', () => {
  const s = strat(baseCfg());
  assert.equal(s._classifySimpleRegime(choppy, 10), 'QUIET');
});

test('CHOP when mid-vol and not trending', () => {
  const s = strat(baseCfg());
  assert.equal(s._classifySimpleRegime(choppy, 15), 'CHOP');
});

test('ATR%-based fallback when VIX absent (high ATR → VOLATILE)', () => {
  const s = strat(baseCfg());
  // ~0.3% ATR on a ~23000 price, flat direction → high-vol branch via atrPct
  const wide = mkView(Array.from({ length: 25 }, (_, i) => 23000 + (i % 2 ? 80 : 0)));
  assert.equal(s._classifySimpleRegime(wide, null), 'VOLATILE');
});

// ── param selection ──────────────────────────────────────────────────────
test('TREND inherits WFA-tuned base (indicators.supertrend)', () => {
  const s = strat(baseCfg());
  assert.deepEqual(s._selectSupertrendParams('TREND'), { period: 10, multiplier: 2 });
});

test('CHOP / VOLATILE / QUIET use the regime overrides', () => {
  const s = strat(baseCfg());
  assert.deepEqual(s._selectSupertrendParams('CHOP'), { period: 10, multiplier: 3 });
  assert.deepEqual(s._selectSupertrendParams('VOLATILE'), { period: 14, multiplier: 3 });
  assert.deepEqual(s._selectSupertrendParams('QUIET'), { period: 7, multiplier: 2 });
});

test('disabled map → always base params', () => {
  const cfg = baseCfg();
  cfg.regimeSupertrend.enabled = false;
  const s = strat(cfg);
  assert.deepEqual(s._selectSupertrendParams('CHOP'), { period: 10, multiplier: 2 });
  assert.deepEqual(s._selectSupertrendParams('VOLATILE'), { period: 10, multiplier: 2 });
});

test('missing regime entry falls back to base', () => {
  const cfg = baseCfg();
  delete cfg.regimeSupertrend.QUIET;
  const s = strat(cfg);
  assert.deepEqual(s._selectSupertrendParams('QUIET'), { period: 10, multiplier: 2 });
});
