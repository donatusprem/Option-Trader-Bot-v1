/**
 * Phase 7.0 — Per-bar macro replay tests.
 *
 * Coverage:
 *  WS1 — syntheticGiftFromGap math + bias bands
 *  WS2 — DailyMacroFile load/lookup/missing/corrupt + cache
 *  WS3 — BacktestFeatureBundle: legacy fii-only path (back-compat)
 *        rich path: synthetic GIFT + USD/INR + breadth combine into composite
 *        rich path: hard-reject band (|score|≥0.5) is reachable
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { syntheticGiftFromGap } from '../src/analytics/synthetic-gift.js';
import { DailyMacroFile } from '../src/analytics/daily-macro-file.js';
import { BacktestFeatureBundle, COMPOSITE_WEIGHTS } from '../src/analytics/backtest-feature-bundle.js';

function tmpDir(label = 'macro') { return mkdtempSync(path.join(tmpdir(), `${label}-`)); }

// ─── WS1 — synthetic GIFT ──────────────────────────────────────────────

test('WS1 syntheticGift: STRONG_BULL when gap > 0.30%', () => {
  const out = syntheticGiftFromGap(25000, 25080); // 80pt gap = 0.32%
  assert.equal(out.bias, 'STRONG_BULL');
  assert.equal(out.score, 1);
  assert.equal(out.gap, 80);
  assert.ok(out.gapPct > 0.30);
});

test('WS1 syntheticGift: BULL between 0.10% and 0.30%', () => {
  const out = syntheticGiftFromGap(25000, 25040); // 40pt gap = 0.16%
  assert.equal(out.bias, 'BULL');
  assert.equal(out.score, 0.5);
});

test('WS1 syntheticGift: NEUTRAL within ±0.10%', () => {
  const flat = syntheticGiftFromGap(25000, 25010); // 10pt = 0.04%
  assert.equal(flat.bias, 'NEUTRAL');
  assert.equal(flat.score, 0);
});

test('WS1 syntheticGift: STRONG_BEAR symmetry', () => {
  const out = syntheticGiftFromGap(25000, 24910); // -90pt gap = -0.36%
  assert.equal(out.bias, 'STRONG_BEAR');
  assert.equal(out.score, -1);
});

test('WS1 syntheticGift: BEAR between -0.10% and -0.30%', () => {
  const out = syntheticGiftFromGap(25000, 24960); // -40pt = -0.16%
  assert.equal(out.bias, 'BEAR');
  assert.equal(out.score, -0.5);
});

test('WS1 syntheticGift: invalid input returns null', () => {
  assert.equal(syntheticGiftFromGap(null, 25000), null);
  assert.equal(syntheticGiftFromGap(25000, null), null);
  assert.equal(syntheticGiftFromGap(0, 25000), null);
  assert.equal(syntheticGiftFromGap(25000, NaN), null);
});

// ─── WS2 — DailyMacroFile ──────────────────────────────────────────────

test('WS2 DailyMacroFile: returns null when path is null', () => {
  DailyMacroFile._resetCache();
  const f = new DailyMacroFile(null);
  assert.equal(f.lookup('2026-05-09'), null);
});

test('WS2 DailyMacroFile: returns null when file missing', () => {
  DailyMacroFile._resetCache();
  const f = new DailyMacroFile('/no/such/path/macro.json');
  assert.equal(f.lookup('2026-05-09'), null);
});

test('WS2 DailyMacroFile: loads + caches valid JSON, returns record by date', () => {
  DailyMacroFile._resetCache();
  const dir = tmpDir('daily');
  const fp = path.join(dir, 'usd_inr.json');
  writeFileSync(fp, JSON.stringify({
    '2026-05-08': { close: 83.20, intradayTrend: 'INR_STRONG' },
    '2026-05-09': { close: 83.40, intradayTrend: 'INR_WEAK' },
  }));
  try {
    const f = new DailyMacroFile(fp);
    assert.equal(f.lookup('2026-05-08').intradayTrend, 'INR_STRONG');
    assert.equal(f.lookup('2026-05-09').intradayTrend, 'INR_WEAK');
    assert.equal(f.lookup('2099-01-01'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WS2 DailyMacroFile: corrupt JSON treated as missing (no throw)', () => {
  DailyMacroFile._resetCache();
  const dir = tmpDir('corrupt');
  const fp = path.join(dir, 'bad.json');
  writeFileSync(fp, 'not-json');
  try {
    const f = new DailyMacroFile(fp);
    assert.equal(f.lookup('2026-05-09'), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── WS3 — BacktestFeatureBundle (legacy fii-only) ──────────────────────

test('WS3 BacktestFeatureBundle (default): preserves Phase 3.5 fii-only behaviour', () => {
  const b = new BacktestFeatureBundle(); // rich = false (default)
  const out = b.compute({ fii: { ratio: 0.8 }, barDate: '2026-05-09' });
  // 0.30 * (0.8 - 0.5) * 2 = 0.18
  assert.ok(Math.abs(out.fiiComposite.score - 0.18) < 0.001);
  // Still hard-reject UNREACHABLE from fii alone
  const max = b.compute({ fii: { ratio: 1 }, barDate: '2026-05-09' });
  assert.ok(Math.abs(max.fiiComposite.score) < 0.5);
});

test('WS3 BacktestFeatureBundle (default): null fii returns null composite', () => {
  const b = new BacktestFeatureBundle();
  const out = b.compute({});
  assert.equal(out.fiiComposite, null);
});

// ─── WS3 — BacktestFeatureBundle (rich mode) ────────────────────────────

test('WS3 rich-mode: synthetic GIFT contributes to composite', () => {
  const b = new BacktestFeatureBundle({ rich: true });
  // STRONG_BULL gap (gift=+1) + neutral fii (0.5)
  const out = b.compute({
    fii: { ratio: 0.5 },
    barDate: '2026-05-09',
    prevDayClose: 25000,
    dayOpen: 25080, // 80pt = +0.32% → STRONG_BULL
  });
  // 0.35 * 1 + 0.30 * 0 = 0.35
  assert.ok(Math.abs(out.fiiComposite.score - 0.35) < 0.001);
  assert.equal(out.fiiComposite.components.giftScore, 1);
  assert.equal(out.giftNifty.bias, 'STRONG_BULL');
  assert.equal(out.giftNifty.source, 'synthetic-gap');
});

test('WS3 rich-mode: hard-reject band (|score|≥0.5) is REACHABLE on aligned days', () => {
  const b = new BacktestFeatureBundle({ rich: true });
  // STRONG_BULL gap (+0.35) + bullish FII ratio 0.8 (+0.18) = 0.53 → reaches reject band
  const out = b.compute({
    fii: { ratio: 0.8 },
    barDate: '2026-05-09',
    prevDayClose: 25000,
    dayOpen: 25090, // STRONG_BULL
  });
  assert.ok(out.fiiComposite.score >= 0.5, `score=${out.fiiComposite.score} should reach hard-reject band`);
});

test('WS3 rich-mode: USD/INR + breadth files contribute when present', () => {
  DailyMacroFile._resetCache();
  const dir = tmpDir('rich');
  const usdPath = path.join(dir, 'usd.json');
  const breadthPath = path.join(dir, 'breadth.json');
  writeFileSync(usdPath, JSON.stringify({ '2026-05-09': { intradayTrend: 'INR_WEAK' } }));
  writeFileSync(breadthPath, JSON.stringify({ '2026-05-09': { breadthScore: -0.8 } }));
  try {
    const b = new BacktestFeatureBundle({ rich: true, usdInrPath: usdPath, breadthPath });
    const out = b.compute({
      fii: { ratio: 0.5 }, // neutral
      barDate: '2026-05-09',
      prevDayClose: 25000,
      dayOpen: 25000, // NEUTRAL gap
    });
    // 0 (gift) + 0 (fii) + 0.15*(-0.5) + 0.20*(-0.8) = -0.075 + -0.16 = -0.235
    assert.ok(Math.abs(out.fiiComposite.score - (-0.235)) < 0.001, `score=${out.fiiComposite.score}`);
    assert.equal(out.fiiComposite.components.usdScore, -0.5);
    assert.equal(out.fiiComposite.components.breadthScore, -0.8);
    assert.equal(out.usdInr.intradayTrend, 'INR_WEAK');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WS3 rich-mode: missing prevDayClose/dayOpen leaves gift at 0 (graceful)', () => {
  const b = new BacktestFeatureBundle({ rich: true });
  const out = b.compute({ fii: { ratio: 0.7 }, barDate: '2026-05-09' });
  // gift=0, fii=0.4, score = 0.30 * 0.4 = 0.12
  assert.ok(Math.abs(out.fiiComposite.score - 0.12) < 0.001);
  assert.equal(out.giftNifty, null);
});

test('WS3 rich-mode: composite weights match live FiiCompositeScore', () => {
  // Mirror live (src/data-sources/fii-composite.js): 0.35/0.30/0.15/0.20
  assert.equal(COMPOSITE_WEIGHTS.W_GIFT, 0.35);
  assert.equal(COMPOSITE_WEIGHTS.W_FII, 0.30);
  assert.equal(COMPOSITE_WEIGHTS.W_USD, 0.15);
  assert.equal(COMPOSITE_WEIGHTS.W_BREADTH, 0.20);
});

test('WS3 rich-mode: getBundle() alias matches compute()', () => {
  const b = new BacktestFeatureBundle({ rich: true });
  const ctx = { fii: { ratio: 0.6 }, barDate: '2026-05-09', prevDayClose: 25000, dayOpen: 25080 };
  const a = b.compute(ctx);
  const c = b.getBundle(ctx);
  assert.equal(a.fiiComposite.score, c.fiiComposite.score);
});
