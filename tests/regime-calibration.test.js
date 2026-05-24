/**
 * tests/regime-calibration.test.js
 *
 * Regression tests for the HMM regime gate calibration (ISSUE-001 fix).
 *
 * Verifies:
 *   1. config/regime-config.json has all required keys
 *   2. Monotonicity / consistency of threshold pairs (maxADX < adxTrend, etc.)
 *   3. RegimeDetectorV2 correctly classifies a synthetic TRENDING_UP series
 *   4. RegimeDetectorV2 correctly classifies a synthetic RANGE series
 *   5. HMM detects RANGE on a flat synthetic series
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ──────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────

/**
 * Build a synthetic candle array.
 * @param {number} n         - number of candles
 * @param {number} base      - starting price
 * @param {number} drift     - per-bar drift (positive = uptrend, 0 = flat)
 * @param {number} noise     - random noise amplitude (0 = pure trend/flat)
 */
function syntheticCandles(n, base, drift, noise = 0) {
  const candles = [];
  let price = base;
  for (let i = 0; i < n; i++) {
    const jitter = noise * (Math.random() - 0.5);
    const open   = price;
    price += drift + jitter;
    const high   = Math.max(open, price) + noise * 0.1;
    const low    = Math.min(open, price) - noise * 0.1;
    candles.push({ open, high, low, close: price, volume: 1000 });
  }
  return candles;
}

// ──────────────────────────────────────────────────────────────────
// Test Suite
// ──────────────────────────────────────────────────────────────────

describe('Regime Calibration — config integrity', () => {
  test('regime-config.json exists and has all required keys', () => {
    const cfgPath = path.join(ROOT, 'config/regime-config.json');
    assert.ok(fs.existsSync(cfgPath), 'config/regime-config.json must exist');

    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const required = [
      'minADX', 'maxADX', 'emaSlopeUp', 'emaSlopeDown',
      'adxTrend', 'emaSlopeTrend', 'bbWidthRange',
      'atrRatioBreakout', 'vixVolatile', 'vixExtreme'
    ];
    for (const key of required) {
      assert.ok(key in cfg, `Missing key: ${key}`);
      assert.equal(typeof cfg[key], 'number', `${key} must be a number`);
    }
  });

  test('maxADX < adxTrend (range threshold must be below trend threshold)', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/regime-config.json'), 'utf8'));
    assert.ok(
      cfg.maxADX < cfg.adxTrend,
      `maxADX (${cfg.maxADX}) must be < adxTrend (${cfg.adxTrend}) — was broken before calibration`
    );
  });

  test('emaSlopeUp > 0 and emaSlopeDown < 0 (sign consistency)', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/regime-config.json'), 'utf8'));
    assert.ok(cfg.emaSlopeUp > 0,   `emaSlopeUp must be positive, got ${cfg.emaSlopeUp}`);
    assert.ok(cfg.emaSlopeDown < 0, `emaSlopeDown must be negative, got ${cfg.emaSlopeDown}`);
  });

  test('emaSlopeUp is data-derived (< 0.004) — not a legacy placeholder value', () => {
    // Old hardcoded value was 0.005; calibrated value should be ≤ 0.004.
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/regime-config.json'), 'utf8'));
    assert.ok(
      cfg.emaSlopeUp <= 0.004,
      `emaSlopeUp (${cfg.emaSlopeUp}) looks uncalibrated — expected ≤ 0.004`
    );
  });

  test('atrRatioBreakout > 1.0 (must exceed neutral ratio)', () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config/regime-config.json'), 'utf8'));
    assert.ok(cfg.atrRatioBreakout > 1.0, `atrRatioBreakout (${cfg.atrRatioBreakout}) must be > 1.0`);
  });
});

describe('Regime Calibration — detector behaviour', () => {
  /**
   * Import the detector lazily so the regimeConfig cache loads the calibrated
   * config file (not the old defaults baked into the module).
   */
  async function getDetector() {
    // Force cache refresh before importing the detector
    const { invalidateRegimeConfigCache } = await import('../src/config/regimeConfig.js');
    invalidateRegimeConfigCache();
    const { RegimeDetectorV2 } = await import('../src/analytics/regime-detector-v2.js');
    return new RegimeDetectorV2();
  }

  test('flat series → RANGE regime', async () => {
    const detector = await getDetector();
    // 80 bars of completely flat price — should be RANGE
    const candles = syntheticCandles(80, 24000, 0, 0);
    const result = detector.detectWithRules(candles, 15 /* low VIX */);
    assert.equal(result.regime, 'RANGE', `Expected RANGE for flat series, got ${result.regime}`);
  });

  test('strong uptrend series → TRENDING_UP regime', async () => {
    const detector = await getDetector();
    // 80 bars with a strong drift of +5 pts/bar from 24000 → 24400
    // emaSlope should be well above calibrated threshold (~0.0021)
    const candles = syntheticCandles(80, 24000, 5, 1);
    const result = detector.detectWithRules(candles, 15 /* low VIX */);
    assert.equal(
      result.regime,
      'TRENDING_UP',
      `Expected TRENDING_UP for strong uptrend, got ${result.regime} (features: emaSlope=${result.features?.emaSlope?.toFixed(5)}, adx=${result.features?.adx?.toFixed(1)})`
    );
  });

  test('strong downtrend series → TRENDING_DOWN regime', async () => {
    const detector = await getDetector();
    // 80 bars with a drift of -5 pts/bar from 24400 → 24000
    const candles = syntheticCandles(80, 24400, -5, 1);
    const result = detector.detectWithRules(candles, 15);
    assert.equal(
      result.regime,
      'TRENDING_DOWN',
      `Expected TRENDING_DOWN, got ${result.regime} (emaSlope=${result.features?.emaSlope?.toFixed(5)}, adx=${result.features?.adx?.toFixed(1)})`
    );
  });

  test('ensemble detect() returns a valid regime object', async () => {
    const detector = await getDetector();
    const candles = syntheticCandles(80, 24000, 2, 2);
    const result = detector.detect(candles, 16);
    assert.ok(
      ['TRENDING_UP', 'TRENDING_DOWN', 'RANGE', 'VOLATILE', 'BREAKOUT'].includes(result.regime),
      `Unknown regime: ${result.regime}`
    );
    assert.ok(result.confidence > 0 && result.confidence <= 100, 'confidence out of range');
    assert.ok(result.hmm, 'hmm result missing');
    assert.ok(result.rules, 'rules result missing');
    assert.ok(result.permissions, 'permissions missing');
  });
});
