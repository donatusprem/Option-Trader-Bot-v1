/**
 * scripts/calibrate-regime.js
 *
 * Calibrate HMM regime thresholds from 11-year Nifty 5-minute data.
 *
 * Output: quantile distributions for emaSlope, ADX, atrRatio + recommended
 * config values written to config/regime-config.json (with backup).
 *
 * Quantile strategy:
 *   emaSlope (abs)  → P75  (last 4 years, post-COVID regime)
 *   emaSlope (pos)  → P75  (last 4 years) → emaSlopeUp
 *   emaSlope (pos)  → P75  (last 4 years) → -(value) → emaSlopeDown
 *   ADX              → P60  (all years — structurally stable)
 *   atrRatio         → P80  (all years)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const DATA_FILE = path.join(ROOT, 'data_bank/historical/nifty_5minute_full.json');
const CONFIG_FILE = path.join(ROOT, 'config/regime-config.json');
const BACKUP_FILE = path.join(ROOT, 'config/regime-config.json.backup-calibration');

// ─── Utilities ────────────────────────────────────────────────────────────────

function percentile(sortedArr, p) {
  if (sortedArr.length === 0) return 0;
  const idx = (p / 100) * (sortedArr.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedArr[lo];
  return sortedArr[lo] * (hi - idx) + sortedArr[hi] * (idx - lo);
}

function quantiles(sortedArr, ps) {
  return ps.map(p => ({ p, value: percentile(sortedArr, p) }));
}

function printTable(label, rows) {
  const cols = ['P25', 'P50', 'P75', 'P90', 'P95'];
  console.log(`\n  ── ${label} ──────────────────────────────────`);
  console.log(`  ${cols.join('        ')}`);
  for (const row of rows) {
    const vals = [25, 50, 75, 90, 95].map(p => percentile(row.values, p));
    const padded = vals.map(v => v.toFixed(5).padStart(9));
    console.log(`  ${padded.join('  ')}   ← ${row.label}`);
  }
}

// ─── Technical Indicators (inlined to avoid module-loading issues) ──────────

function EMA(values, period) {
  if (!values || values.length < period) return values?.[values.length - 1] ?? 0;
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function ATR(highs, lows, closes, period = 14) {
  if (highs.length < period) return 1;
  const trs = [];
  for (let i = 1; i < highs.length; i++) {
    const hl = highs[i] - lows[i];
    const hc = Math.abs(highs[i] - closes[i - 1]);
    const lc = Math.abs(lows[i] - closes[i - 1]);
    trs.push(Math.max(hl, hc, lc));
  }
  return EMA(trs, period);
}

// Match src/analytics/indicators.js ADX exactly (Wilder's smoothing, average DX over last `period` bars)
function ADX(highs, lows, closes, period = 14) {
  if (highs.length < period * 2 + 1) return 20;
  const n = highs.length;
  const plusDM = new Array(n).fill(0);
  const minusDM = new Array(n).fill(0);
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const upMove = highs[i] - highs[i - 1];
    const downMove = lows[i - 1] - lows[i];
    if (upMove > downMove && upMove > 0) plusDM[i] = upMove;
    if (downMove > upMove && downMove > 0) minusDM[i] = downMove;
    tr[i] = Math.max(highs[i] - lows[i], Math.abs(highs[i] - closes[i - 1]), Math.abs(lows[i] - closes[i - 1]));
  }
  const smooth = (data) => {
    const s = new Array(data.length).fill(0);
    let sum = 0;
    for (let i = 1; i <= period; i++) sum += data[i];
    s[period] = sum;
    for (let i = period + 1; i < data.length; i++) s[i] = s[i - 1] - s[i - 1] / period + data[i];
    return s;
  };
  const sTR = smooth(tr), sPlusDM = smooth(plusDM), sMinusDM = smooth(minusDM);
  const dx = new Array(n).fill(0);
  for (let i = period; i < n; i++) {
    const plusDI = (sPlusDM[i] / sTR[i]) * 100;
    const minusDI = (sMinusDM[i] / sTR[i]) * 100;
    dx[i] = Math.abs(plusDI - minusDI) / (plusDI + minusDI) * 100;
  }
  let adxSum = 0;
  for (let i = n - period; i < n; i++) adxSum += dx[i];
  return adxSum / period;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('Loading Nifty 5-minute data…');
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch (e) {
    console.error(`Cannot read ${DATA_FILE}: ${e.message}`);
    process.exit(1);
  }
  console.log(`Loaded ${raw.length.toLocaleString()} bars`);

  const cutoff4y = new Date('2022-01-01T00:00:00.000Z');
  const recent = raw.filter(c => new Date(c.date) >= cutoff4y);
  console.log(`Recent window (2022+): ${recent.length.toLocaleString()} bars`);

  const closesAll  = raw.map(c => c.close);
  const closesRecent = recent.map(c => c.close);
  const highsAll   = raw.map(c => c.high);
  const lowsAll    = raw.map(c => c.low);
  const highsRecent = recent.map(c => c.high);
  const lowsRecent  = recent.map(c => c.low);

  // ── Feature extraction ────────────────────────────────────────────────────
  console.log('\nExtracting features (this may take a moment)…');

  function extractEmaSlopeSeries(closes, winsize = 50) {
    const slopes = [];
    for (let i = winsize; i < closes.length; i++) {
      const slice = closes.slice(i - winsize, i + 1);
      const ema20 = EMA(slice, 20);
      const ema50 = EMA(slice, 50);
      if (ema50 === 0) continue;
      slopes.push((ema20 - ema50) / ema50);
    }
    return slopes;
  }

  function extractADXSeries(highs, lows, closes) {
    const adxs = [];
    for (let i = 50; i < closes.length; i++) {
      const h = highs.slice(i - 50, i + 1);
      const l = lows.slice(i - 50, i + 1);
      const c = closes.slice(i - 50, i + 1);
      adxs.push(ADX(h, l, c, 14));
    }
    return adxs;
  }

  function extractATRratioSeries(highs, lows, closes) {
    const ratios = [];
    for (let i = 50; i < closes.length; i++) {
      const h = highs.slice(i - 50, i + 1);
      const l = lows.slice(i - 50, i + 1);
      const c = closes.slice(i - 50, i + 1);
      const a14 = ATR(h, l, c, 14);
      const a20 = ATR(h, l, c, 20);
      if (a20 === 0) continue;
      ratios.push(a14 / a20);
    }
    return ratios;
  }

  const slopeAll    = extractEmaSlopeSeries(closesAll);
  const slopeRecent = extractEmaSlopeSeries(closesRecent);
  const adxAll      = extractADXSeries(highsAll, lowsAll, closesAll);
  const adxRecent   = extractADXSeries(highsRecent, lowsRecent, closesRecent);
  const atrAll      = extractATRratioSeries(highsAll, lowsAll, closesAll);
  const atrRecent   = extractATRratioSeries(highsRecent, lowsRecent, closesRecent);

  console.log(`  emaSlope (all): ${slopeAll.length.toLocaleString()} samples`);
  console.log(`  emaSlope (recent): ${slopeRecent.length.toLocaleString()} samples`);
  console.log(`  ADX (all): ${adxAll.length.toLocaleString()} samples`);
  console.log(`  ADX (recent): ${adxRecent.length.toLocaleString()} samples`);
  console.log(`  atrRatio (all): ${atrAll.length.toLocaleString()} samples`);
  console.log(`  atrRatio (recent): ${atrRecent.length.toLocaleString()} samples`);

  // Sort for quantile computation
  const slopeAbsSorted = [...slopeAll].map(Math.abs).sort((a, b) => a - b);
  const slopePosSorted = [...slopeRecent].filter(s => s > 0).sort((a, b) => a - b);
  const adxSorted     = [...adxAll].sort((a, b) => a - b);
  const adxRecSorted  = [...adxRecent].sort((a, b) => a - b);
  const atrSorted     = [...atrAll].sort((a, b) => a - b);

  // ── Print distributions ────────────────────────────────────────────────────
  console.log('\n\n══════════════════════════════════════════════════');
  console.log('  QUANTILE DISTRIBUTIONS');
  console.log('══════════════════════════════════════════════════');

  console.log('\n  ── emaSlope |absolute| (all years, n=%d) ──────────', slopeAll.length);
  console.log('   P25        P50        P75        P90        P95');
  const slopeAbsQ = [25,50,75,90,95].map(p => percentile(slopeAbsSorted, p));
  console.log('  %9.5f  %9.5f  %9.5f  %9.5f  %9.5f',
    ...slopeAbsQ);

  console.log('\n  ── emaSlope positive (recent 4y, n=%d) ─────────', slopePosSorted.length);
  const slopePosQ = [25,50,75,90,95].map(p => percentile(slopePosSorted, p));
  console.log('  %9.5f  %9.5f  %9.5f  %9.5f  %9.5f',
    ...slopePosQ);

  const P40_adx = percentile(adxSorted, 40);
  const P50_adx = percentile(adxSorted, 50);
  const P60_adx = percentile(adxSorted, 60);

  console.log('\n  ── ADX (all years, n=%d) ─────────────────────', adxAll.length);
  console.log('  P40        P50        P60');
  console.log('  %9.5f  %9.5f  %9.5f',
    P40_adx, percentile(adxSorted, 50), P60_adx);

  console.log('\n  ── ADX (recent 4y, n=%d) ──────────────────────', adxRecent.length);
  const adxRecP40 = percentile(adxRecSorted, 40);
  const adxRecP60 = percentile(adxRecSorted, 60);
  console.log('  P40        P50        P60');
  console.log('  %9.5f  %9.5f  %9.5f',
    adxRecP40, percentile(adxRecSorted, 50), adxRecP60);

  console.log('\n  ── atrRatio (all years, n=%d) ────────────────', atrAll.length);
  const atrQ = [25,50,75,80,90,95].map(p => percentile(atrSorted, p));
  console.log('  P25        P50        P75        P80        P90        P95');
  console.log('  %9.5f  %9.5f  %9.5f  %9.5f  %9.5f  %9.5f',
    ...atrQ);

  // ── Recommended thresholds ────────────────────────────────────────────────
  // Loosened 2026-05-23: P75→P50 (slope) and P60→P50 (ADX). The old P60∩P75 AND
  // intersection starved the regime gate (~7-9% TREND bars) → WFA combos never
  // reached MIN_TRADES. P50 lets signals reach the downstream quality gates.
  const P50_slopeAbs  = percentile(slopeAbsSorted, 50);
  const P50_slopePos  = percentile(slopePosSorted, 50);
  const P80_atr       = percentile(atrSorted, 80);

  const emaSlopeTrend  = Math.round(P50_slopeAbs  * 1e6) / 1e6;
  const emaSlopeUp     = Math.round(P50_slopePos  * 1e6) / 1e6;
  const emaSlopeDown   = -emaSlopeUp;
  const adxTrend       = Math.round(P50_adx * 10) / 10;
  const minADX         = Math.round(P50_adx * 10) / 10;
  const maxADX         = Math.round(P40_adx * 10) / 10;
  const atrRatioBreakout = Math.round(P80_atr * 1000) / 1000;

  console.log('\n\n══════════════════════════════════════════════════');
  console.log('  RECOMMENDED THRESHOLDS');
  console.log('══════════════════════════════════════════════════');
  console.log(`
  emaSlopeTrend      = ${emaSlopeTrend}   (P50 of |emaSlope|, all years)
  emaSlopeUp         = ${emaSlopeUp}   (P50 of positive emaSlope, recent 4y)
  emaSlopeDown       = ${emaSlopeDown}  (symmetric of emaSlopeUp)
  adxTrend           = ${adxTrend}   (P50 of ADX, all years)
  minADX             = ${minADX}   (same as adxTrend — HMM emission floor)
  maxADX             = ${maxADX}   (P40 of ADX — RANGE upper cap)
  atrRatioBreakout    = ${atrRatioBreakout}  (P80 of atrRatio, all years)
  bbWidthRange       = 4        (unchanged — not in dataset scope)
  vixVolatile        = 22       (unchanged)
  vixExtreme         = 28       (unchanged)
`);

  // ── Write config ──────────────────────────────────────────────────────────
  const newConfig = {
    minADX: minADX,
    maxADX: maxADX,
    emaSlopeUp: emaSlopeUp,
    emaSlopeDown: emaSlopeDown,
    adxTrend: adxTrend,
    emaSlopeTrend: emaSlopeTrend,
    bbWidthRange: 4,
    atrRatioBreakout: atrRatioBreakout,
    vixVolatile: 22,
    vixExtreme: 28,
    volumeRatioThreshold: 1.5
  };

  // Backup
  if (fs.existsSync(CONFIG_FILE)) {
    fs.copyFileSync(CONFIG_FILE, BACKUP_FILE);
    console.log(`Backed up old config → ${BACKUP_FILE}`);
  }

  fs.writeFileSync(CONFIG_FILE, JSON.stringify(newConfig, null, 2));
  console.log(`\nWrote calibrated config → ${CONFIG_FILE}`);

  // Sanity checks
  const sanity = [];
  if (emaSlopeUp > 0) sanity.push('emaSlopeUp > 0 ✓');
  else sanity.push('emaSlopeUp > 0 ✗ FAIL');
  if (emaSlopeDown < 0) sanity.push('emaSlopeDown < 0 ✓');
  else sanity.push('emaSlopeDown < 0 ✗ FAIL');
  if (maxADX < adxTrend) sanity.push(`maxADX (${maxADX}) < adxTrend (${adxTrend}) ✓`);
  else sanity.push(`maxADX < adxTrend ✗ FAIL (maxADX=${maxADX}, adxTrend=${adxTrend})`);
  if (atrRatioBreakout > 1.0) sanity.push(`atrRatioBreakout (${atrRatioBreakout}) > 1.0 ✓`);
  else sanity.push('atrRatioBreakout > 1.0 ✗ FAIL');

  console.log('\n  Sanity checks:');
  for (const s of sanity) console.log(`  ${s}`);
}

main().catch(e => { console.error(e); process.exit(1); });