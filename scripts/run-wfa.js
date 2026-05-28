import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import os from 'os';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { BacktestFeatureBundle } from '../src/analytics/backtest-feature-bundle.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger, setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

// Phase 3.5: opt-in macro on OOS validator engine. Mirrors wfa-worker default.
const WFA_MACRO = process.env.WFA_MACRO !== '0';
// Phase 7.0: opt-in rich macro replay (must match worker setting for IS/OOS parity).
const WFA_MACRO_RICH = process.env.WFA_MACRO_RICH === '1';
const MACRO_USD_PATH = process.env.WFA_MACRO_USD_PATH || 'data_bank/macro/usd_inr_daily_history.json';
const MACRO_BREADTH_PATH = process.env.WFA_MACRO_BREADTH_PATH || 'data_bank/macro/breadth_daily_history.json';
const MACRO_OILGOLD_PATH = process.env.WFA_MACRO_OILGOLD_PATH || 'data_bank/macro/oil_gold_daily_history.json';

// Simple mode: test the live Supertrend-only path (what's actually trading).
// Tiny grid (15 combos), runs in minutes. Enable with --simple flag.
const SIMPLE_MODE = process.argv.includes('--simple');

// Path B: opt-in RANGE-regime buy-side fade (must match worker for IS/OOS parity).
// Default OFF. Enable with WFA_RANGE_REVERSION=1; override cfg via WFA_RANGE_CFG (JSON).
const WFA_RANGE_REVERSION = process.env.WFA_RANGE_REVERSION === '1';
const WFA_TREND_CONT = process.env.WFA_TREND_CONT === '1';
const WFA_ORB = process.env.WFA_ORB === '1';
const WFA_USE_Q_LEARNING = process.env.WFA_USE_Q_LEARNING === '1' || process.argv.includes('--use-q');
if (WFA_USE_Q_LEARNING) {
  process.env.WFA_USE_Q_LEARNING = '1';
}
const _pc = (v) => { try { return v ? JSON.parse(v) : undefined; } catch { return undefined; } };
const WFA_RANGE_CFG = _pc(process.env.WFA_RANGE_CFG);
const WFA_TREND_CFG = _pc(process.env.WFA_TREND_CFG);
const WFA_ORB_CFG = _pc(process.env.WFA_ORB_CFG);

const log = createLogger('WFA');

// WFA Performance Tracking
const wfaMetrics = {
  startTime: null,
  windowsProcessed: 0,
  combosPerWindow: 0,
  totalCombos: 0,
  cacheHits: 0,
  cacheMisses: 0,
  earlyTerminations: 0,
  windowTimings: [],
  gateFailureReasons: {},
  rejectionCounts: {}
};

// Pre-computed state cache - shared across workers for same date range
const stateCache = new Map();

const PARAM_GRID = {
  // Optimized high-fidelity grid: reduced granularity for fast sweeps with premium coverage (486 combos)
  smc: { fvgMinSize: [3, 5, 8], swingLength: [1, 2, 3] },
  vwap: {
    sdMultipliers: [
      [0.5, 1.0, 1.5],
      [1.0, 2.0, 3.0]
    ]
  },
  rsi: null, // still disabled for intraday
  supertrend: { multiplier: [1.5, 2.5, 3.5] },
  ema: { fast: [5, 9, 13], medium: [14, 26, 34] },
};
// ---------------- Pruning SMC combos -----------------
const SMC_FAIL_THRESHOLD = 0.6; // prune if fails in >=60% of windows
const smcStats = new Map(); // key => { failCount }
const excludedSMC = new Set(); // keys to exclude from future grids

function generateCombos(excludeSet = new Set()) {
  const combos = [];
  for (const fvg of PARAM_GRID.smc.fvgMinSize) {
    for (const sw of PARAM_GRID.smc.swingLength) {
      const smcKey = `${fvg}-${sw}`;
      if (excludeSet.has(smcKey)) continue; // prune failing SMC combos
      for (const sd of PARAM_GRID.vwap.sdMultipliers) {
        // RSI removed - iterate only over supertrend/EMA
        for (const stM of PARAM_GRID.supertrend.multiplier) {
          for (const eF of PARAM_GRID.ema.fast) {
            for (const eM of PARAM_GRID.ema.medium) {
              combos.push({
                smc: { fvgMinSize: fvg, swingLength: sw, atrPeriod: 14 },
                vwap: { enabled: true, sdMultipliers: sd },
                rsi: null,
                supertrend: { period: 10, multiplier: stM },
                ema: { fast: eF, medium: eM, slow: 50 },
                macd: { fast: 12, slow: 26, signal: 9 },
                bollinger: null,
                atr: { period: 14 },
                adx: { period: 14, threshold: 18 }
              });
            }
          }
        }
      }
    }
  }
  return combos;
}

// VWAP CROSSOVER grid: crossLookback × targetSD × stopBuffer × emaSlope = 3×2×2×2 = 24 combos.
// Strategy: literal cross of session VWAP → enter that direction (evaluateVWAPCross).
// Stop at VWAP ∓ stopBuffer*SD. Target at ±targetSD*SD band. Light path (1 worker, no SMC).
const VWAP_PARAM_GRID = {
  crossLookback: [1, 2, 3],     // bars before the cross required on the opposite side
  targetSD:      [1.0, 1.5],    // target band distance in SD units
  stopBuffer:    [0.25, 0.5],   // stop distance past VWAP in SD units
  emaSlope:      [true, false], // EMA21 slope filter on/off
};

function generateSimpleCombos() {
  const combos = [];
  for (const cl of VWAP_PARAM_GRID.crossLookback) {
    for (const sd of VWAP_PARAM_GRID.targetSD) {
      for (const sb of VWAP_PARAM_GRID.stopBuffer) {
        for (const es of VWAP_PARAM_GRID.emaSlope) {
          combos.push({
            smc: { fvgMinSize: 3, swingLength: 1, atrPeriod: 14 },
            vwap: { enabled: true, sdMultipliers: [0.5, 1.5, 2.5] },
            rsi: null,
            supertrend: { period: 10, multiplier: 2 },
            ema: { fast: 7, medium: 21, slow: 50 },
            macd: { fast: 12, slow: 26, signal: 9 },
            bollinger: null,
            atr: { period: 14 },
            adx: { period: 14, threshold: 18 },
            // VWAP crossover signal config — consumed by evaluateVWAPCross via p.vwapCfg
            vwapCfg: { crossLookback: cl, targetSD: sd, stopBuffer: sb, emaSlope: es },
          });
        }
      }
    }
  }
  return combos;
}

const addMonths = (dateStr, n) => {
  const d = new Date(dateStr);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().split('T')[0];
};

async function runWorkerTask(workerScript, chunk, fromDate, toDate, workerId, confluenceMode = false, bypassRegimeGate = false, simpleMode = false, useQLearning = false) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      env: { ...process.env, WORKER_ID: String(workerId) }
    });
    worker.postMessage({ type: 'RUN_CHUNK', workerId, chunk, fromDate, toDate, confluenceMode, bypassRegimeGate, simpleMode, useQLearning });
    worker.on('message', (msg) => {
      console.log('Received worker message:', msg);
      // Robust guard against malformed or null messages from worker
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
        console.warn('Received malformed worker message, ignoring:', msg);
        return;
      }
      if (msg.type === 'CHUNK_RESULT') {
        worker.terminate();
        resolve(msg.results);
      } else if (msg.type === 'ERROR') {
        worker.terminate();
        reject(new Error(msg.error));
      }
    });
    worker.on('error', (err) => {
      reject(err);
    });
    worker.on('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker stopped with exit code ${code}`));
    });
  });
}

async function runGridParallel(combos, fromDate, toDate, confluenceMode = false, bypassRegimeGate = false, simpleMode = false, useQLearning = false) {
  // Each worker loads the full 5m bank (~36MB JSON) and keeps an indicator
  // cache hot. Past 4 workers on a 17GB box the system thrashes swap and
  // throughput collapses; 4 strikes the right balance.
  // Simple mode: tiny grid (15 combos), no parallelism benefit — cap at 1 worker.
  const cap = simpleMode ? 1 : (Number(process.env.WFA_WORKERS) || 4);
  const numWorkers = Math.min(os.cpus().length - 1, cap);
  const chunkSize = Math.ceil(combos.length / numWorkers);
  const tasks = [];

  const workerScript = path.resolve('scripts/wfa-worker.js');

  for (let i = 0; i < numWorkers; i++) {
    const chunk = combos.slice(i * chunkSize, (i + 1) * chunkSize);
    if (chunk.length === 0) continue;
    tasks.push(runWorkerTask(workerScript, chunk, fromDate, toDate, i, confluenceMode, bypassRegimeGate, simpleMode, useQLearning));
  }
  
  const resultsArrays = await Promise.all(tasks);
  return resultsArrays.flat();
}

// Smoke-test knobs: set WFA_LIMIT_COMBOS / WFA_LIMIT_WINDOWS to trim the run
// so instrumentation can be verified in seconds rather than hours.
const COMBO_LIMIT = Number(process.env.WFA_LIMIT_COMBOS) || Infinity;
const WINDOW_LIMIT = Number(process.env.WFA_LIMIT_WINDOWS) || Infinity;
const TOP_K = 20;

function median(xs) {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function generateRecommendations(metrics) {
  const recs = [];
  const gates = metrics.gateFailureReasons;
  const rejections = metrics.rejectionCounts;
  
  // Analyze gate failures
  if (gates['low_sample']) {
    recs.push({ type: 'param', priority: 'high', message: 'Most combos have low trade count - consider widening entry conditions or reducing minTrades requirement' });
  }
  if (gates['pf_weak']) {
    recs.push({ type: 'indicators', priority: 'high', message: 'PF consistently below 1.6 - may need stricter entry filters or different indicator combinations' });
  }
  if (gates['high_risk']) {
    recs.push({ type: 'risk', priority: 'medium', message: 'High consecutive losses detected - consider tighter stops or position sizing adjustments' });
  }
  
  // Analyze rejections
  if (rejections['warmup'] > 0) {
    recs.push({ type: 'data', priority: 'low', message: 'Warmup rejections present - normal for initial bars' });
  }
  if (rejections['regimeChop'] > rejections['regimeTrending'] * 2) {
    recs.push({ type: 'regime', priority: 'high', message: 'Frequent regime rejections - verify regime detector is working correctly' });
  }
  
  // Performance recommendations
  if (metrics.avgTimePerComboMs > 50) {
    recs.push({ type: 'perf', priority: 'medium', message: 'Slow backtesting - consider pre-computing more state or reducing param grid' });
  }
  
  return recs;
}

function percentile(xs, p) {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  log.info('═══════════════════════════════════════════════════');
  log.info('  WFA OPTIMIZATION + ANALYSIS');
  log.info('═══════════════════════════════════════════════════');
  
  wfaMetrics.startTime = Date.now();

  if (SIMPLE_MODE) {
    log.info('MODE: --simple (Supertrend-only, live-path aligned)');
  }
  let combos = SIMPLE_MODE ? generateSimpleCombos() : generateCombos(excludedSMC);
  if (Number.isFinite(COMBO_LIMIT) && COMBO_LIMIT < combos.length) {
    combos = combos.slice(0, COMBO_LIMIT);
    log.warn(`WFA_LIMIT_COMBOS=${COMBO_LIMIT} → using first ${combos.length} of full grid (smoke mode)`);
  } else {
    log.info(`Generated ${combos.length} parameter combos${SIMPLE_MODE ? ' (simple grid)' : ''}, running full grid search.`);
  }

  let trainStart = (() => {
  const now = new Date();
  const twoYearsAgo = new Date(now.getFullYear() - 2, now.getMonth(), now.getDate());
  return twoYearsAgo.toISOString().split('T')[0];
})();
const latestDate = new Date().toISOString().split('T')[0];
const trainMonths = 6; // keep same
  const testMonths = 2;

  const windows = [];        // gated windows used for WFOE
  const distribution = [];   // every window's top-K, gate-agnostic

  setLogSilent(true);
  let bestParamsOverall = null;

  while (true) {
    const trainEnd = addMonths(trainStart, trainMonths);
    const testEnd = addMonths(trainEnd, testMonths);
    if (testEnd > latestDate) break;
    if (distribution.length >= WINDOW_LIMIT) {
      console.log(`WFA_LIMIT_WINDOWS=${WINDOW_LIMIT} reached, stopping early.`);
      break;
    }

    const windowStartTime = Date.now();
    console.log(`\n═══════════════════════════════════════════════════`);
    console.log(`Window ${distribution.length + 1}: ${trainStart} → ${trainEnd} (OOS: ${testEnd})`);
    console.log(`═══════════════════════════════════════════════════`);
    
    const confluenceMode = process.argv.includes('--mode=confluence');
    const bypassRegimeGate = process.argv.includes('--bypass-regime') || process.argv.includes('--bypass-gate');
    console.log(`Running ${combos.length} combos | Mode: ${confluenceMode ? 'confluence' : SIMPLE_MODE ? 'simple' : 'legacy'} | Bypass Regime: ${bypassRegimeGate} (via --bypass-gate) | SimpleMode: ${SIMPLE_MODE} | useQLearning: ${WFA_USE_Q_LEARNING}`);

    const isResults = await runGridParallel(combos, trainStart, trainEnd, confluenceMode, bypassRegimeGate, SIMPLE_MODE, WFA_USE_Q_LEARNING);

    if (WFA_USE_Q_LEARNING) {
      setLogSilent(false);
      log.info('Consolidating parallel worker Q-tables into main knowledge bank...');
      try {
        const cp = await import('child_process');
        cp.execSync('node scripts/consolidate-q-learning.js', { stdio: 'inherit' });
      } catch (err) {
        log.error('Failed to consolidate worker Q-tables', { error: err.message });
      }
      setLogSilent(true);
    }
    
    const windowTime = Date.now() - windowStartTime;
    wfaMetrics.windowTimings.push({ window: distribution.length + 1, timeMs: windowTime });
    wfaMetrics.windowsProcessed++;
    wfaMetrics.combosPerWindow = combos.length;
    console.log(`Window completed in ${(windowTime/1000).toFixed(1)}s | Avg: ${(windowTime/combos.length).toFixed(1)}ms/combo`);

    // Always record this window's distribution — gate-agnostic, ranked by raw PnL
    const byPnl = [...isResults].sort((a, b) => b.totalPnl - a.totalPnl);
    const passers = isResults.filter(r => r.score > 0);
    const pfs = isResults.map(r => r.pf);
    const pnls = isResults.map(r => r.totalPnl);

    // Aggregate gate-fail attribution + rejection counters
    const gateFailBuckets = {};
    const aggRejections = { setup: {}, engine: {} };
    for (const r of isResults) {
      if (r.gateFailReason) {
        const key = r.gateFailReason.split('(')[0];
        gateFailBuckets[key] = (gateFailBuckets[key] || 0) + 1;
        wfaMetrics.gateFailureReasons[key] = (wfaMetrics.gateFailureReasons[key] || 0) + 1;
      }
      if (r.rejections?.setup) {
        for (const [k, v] of Object.entries(r.rejections.setup)) {
          aggRejections.setup[k] = (aggRejections.setup[k] || 0) + v;
          wfaMetrics.rejectionCounts[k] = (wfaMetrics.rejectionCounts[k] || 0) + v;
        }
      }
      if (r.rejections?.engine) {
        for (const [k, v] of Object.entries(r.rejections.engine)) {
          aggRejections.engine[k] = (aggRejections.engine[k] || 0) + v;
        }
      }
    }

    distribution.push({
      is: { start: trainStart, end: trainEnd },
      oos: { start: trainEnd, end: testEnd },
      summary: {
        evaluated: isResults.length,
        passedGate: passers.length,
        pfMedian: +median(pfs).toFixed(3),
        pfP90: +percentile(pfs, 90).toFixed(3),
        pnlMedian: Math.round(median(pnls)),
        pnlP90: Math.round(percentile(pnls, 90)),
        gateFailBuckets,         // {no_trades, pf_low, cons_loss_high, ...}
        aggRejections,           // {setup: {...}, engine: {...}} summed across combos
      },
      topByPnl: byPnl.slice(0, TOP_K).map(r => ({
        pf: +r.pf.toFixed(3),
        trades: r.trades,
        winRate: +r.winRate.toFixed(2),
        totalPnl: r.totalPnl,
        maxConsLoss: r.maxConsLoss,
        passesGate: r.score > 0,
        gateFailReason: r.gateFailReason,
        params: r.params,
      })),
    });

    isResults.sort((a, b) => b.score - a.score);
    const bestIS = isResults[0];
    if (!bestIS || bestIS.score === 0) {
      const top = byPnl[0];
      const dominantFail = Object.entries(gateFailBuckets).sort((a, b) => b[1] - a[1])[0];
      const failTag = dominantFail ? `${dominantFail[0]}×${dominantFail[1]}` : 'n/a';
      console.log(`No combos passed gate (dominant fail: ${failTag}). Top-by-PnL: PF=${top?.pf?.toFixed(2)}, PnL=₹${top?.totalPnl}, Trades=${top?.trades}, ConsLoss=${top?.maxConsLoss}`);
      trainStart = addMonths(trainStart, testMonths);
      continue;
    }

    console.log(`Best IS score: ${bestIS.score.toFixed(2)}, PF: ${bestIS.pf.toFixed(2)}, PnL: ${bestIS.totalPnl}`);

    const oosFeatureBundle = WFA_MACRO
      ? new BacktestFeatureBundle({
          rich: WFA_MACRO_RICH,
          usdInrPath: MACRO_USD_PATH,
          breadthPath: MACRO_BREADTH_PATH,
          oilGoldPath: MACRO_OILGOLD_PATH,
        })
      : null;
    const engine = new BacktestEngineV5(null, DirectionalStrategy, { featureBundle: oosFeatureBundle });
    const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
    customConfig.indicators = { ...customConfig.indicators, ...bestIS.params };

    // Simple mode: skip precomputation — per-combo params applied in _runStandard.
    const oosPrecomputed = SIMPLE_MODE
      ? null
      : await engine.precomputeState({
          fromDate: trainEnd,
          toDate: testEnd,
          rangeReversion: WFA_RANGE_REVERSION,
          rangeReversionCfg: WFA_RANGE_CFG,
          trendContinuation: WFA_TREND_CONT,
          trendContCfg: WFA_TREND_CFG,
          orb: WFA_ORB,
          orbCfg: WFA_ORB_CFG
        });

    const oosResult = await engine.run({
      fromDate: trainEnd,
      toDate: testEnd,
      interval: '5minute',
      capital: 100000,
      weeklyExpiry: 'Thursday',
      customConfig,
      confluenceMode: process.argv.includes('--mode=confluence'),
      bypassRegimeGate,
      simpleMode: SIMPLE_MODE || bypassRegimeGate,
      usePrecomputed: !SIMPLE_MODE,
      preComputedStates: SIMPLE_MODE ? undefined : oosPrecomputed,
      vwapCfg: bestIS.params.vwapCfg,        // carry VWAP params into OOS run
      useQLearning: WFA_USE_Q_LEARNING,
      rangeReversion: WFA_RANGE_REVERSION,
      rangeReversionCfg: WFA_RANGE_CFG,
      trendContinuation: WFA_TREND_CONT,
      trendContCfg: WFA_TREND_CFG,
      orb: WFA_ORB,
      orbCfg: WFA_ORB_CFG,
    });
    // V5 doesn't compute profitFactor in _computeMetrics — derive from trades.
    if (oosResult.metrics.profitFactor == null) {
      let gw = 0, gl = 0;
      for (const t of oosResult.trades) { if (t.pnl > 0) gw += t.pnl; else gl += -t.pnl; }
      oosResult.metrics.profitFactor = gl > 0 ? gw / gl : (gw > 0 ? 99 : 0);
    }

    const isProfit = bestIS.totalPnl;
    const oosProfit = oosResult.metrics.totalPnl;

    let wfoe = 0;
    if (isProfit > 0) {
      wfoe = (oosProfit / isProfit) * (trainMonths / testMonths);
    }

    console.log(`OOS PnL: ${oosProfit}, WFOE: ${wfoe.toFixed(2)}`);

    windows.push({
      is: { start: trainStart, end: trainEnd, score: bestIS.score, pf: bestIS.pf, trades: bestIS.trades, pnl: bestIS.totalPnl },
      oos: { start: trainEnd, end: testEnd, score: oosProfit, pf: oosResult.metrics.profitFactor, wfoe, pnl: oosProfit, trades: oosResult.trades.length },
      bestParams: bestIS.params,
    });

    // ---- Pruning SMC stats for this window ----
    const passedSMCKeys = new Set();
    for (const r of isResults) {
      if (r.score > 0) {
        const key = `${r.params.smc.fvgMinSize}-${r.params.smc.swingLength}`;
        passedSMCKeys.add(key);
      }
    }
    for (const fvg of PARAM_GRID.smc.fvgMinSize) {
      for (const sw of PARAM_GRID.smc.swingLength) {
        const key = `${fvg}-${sw}`;
        const stats = smcStats.get(key) || { failCount: 0 };
        if (!passedSMCKeys.has(key)) {
          stats.failCount += 1;
        }
        smcStats.set(key, stats);
      }
    }
    // Determine which SMC combos exceed failure threshold
    const totalWindowsSoFar = wfaMetrics.windowsProcessed; // includes current window
    excludedSMC.clear();
    for (const [key, stats] of smcStats.entries()) {
      if (stats.failCount / totalWindowsSoFar >= SMC_FAIL_THRESHOLD) {
        excludedSMC.add(key);
      }
    }
    if (excludedSMC.size > 0) {
      log.info('Pruned SMC combos based on failure rate', { excludedSMC: Array.from(excludedSMC) });
    }

    // Recompute combos for next window based on updated excludedSMC
    combos = SIMPLE_MODE ? generateSimpleCombos() : generateCombos(excludedSMC);
    if (Number.isFinite(COMBO_LIMIT) && COMBO_LIMIT < combos.length) {
      combos = combos.slice(0, COMBO_LIMIT);
      log.warn(`WFA_LIMIT_COMBOS=${COMBO_LIMIT} → using first ${combos.length} combos after pruning`);
    } else {
      log.info(`Running ${combos.length} combos after pruning`);
    }    
    bestParamsOverall = bestIS.params;
    trainStart = addMonths(trainStart, testMonths);
  }

  setLogSilent(false);

  // Calculate overall performance metrics
  const totalTimeMs = Date.now() - wfaMetrics.startTime;
  const avgWindowTime = wfaMetrics.windowTimings.reduce((a, b) => a + b.timeMs, 0) / wfaMetrics.windowTimings.length;
  
  console.log('\n═══════════════════════════════════════════════════');
  console.log('WFA PERFORMANCE ANALYSIS');
  console.log('═══════════════════════════════════════════════════');
  console.log(`Total Time: ${(totalTimeMs/1000/60).toFixed(1)} minutes`);
  console.log(`Windows: ${wfaMetrics.windowsProcessed} | Combos/Window: ${wfaMetrics.combosPerWindow}`);
  console.log(`Total Evaluations: ${wfaMetrics.windowsProcessed * wfaMetrics.combosPerWindow}`);
  console.log(`Avg Time/Window: ${(avgWindowTime/1000).toFixed(1)}s`);
  
  console.log('\n--- Gate Failure Analysis ---');
  const sortedGates = Object.entries(wfaMetrics.gateFailureReasons).sort((a, b) => b[1] - a[1]);
  for (const [reason, count] of sortedGates.slice(0, 5)) {
    console.log(`  ${reason}: ${count} (${(count / (wfaMetrics.windowsProcessed * wfaMetrics.combosPerWindow) * 100).toFixed(1)}%)`);
  }
  
  console.log('\n--- Top Rejection Reasons ---');
  const sortedRejections = Object.entries(wfaMetrics.rejectionCounts).sort((a, b) => b[1] - a[1]);
  for (const [reason, count] of sortedRejections.slice(0, 5)) {
    console.log(`  ${reason}: ${count}`);
  }
  
  // Save detailed analysis
  const analysisReport = {
    generatedAt: new Date().toISOString(),
    performance: {
      totalTimeMs,
      totalTimeMinutes: totalTimeMs / 1000 / 60,
      windowsProcessed: wfaMetrics.windowsProcessed,
      combosPerWindow: wfaMetrics.combosPerWindow,
      totalEvaluations: wfaMetrics.windowsProcessed * wfaMetrics.combosPerWindow,
      avgWindowTimeMs: avgWindowTime,
      avgTimePerComboMs: avgWindowTime / wfaMetrics.combosPerWindow
    },
    gateFailures: wfaMetrics.gateFailureReasons,
    rejections: wfaMetrics.rejectionCounts,
    windowTimings: wfaMetrics.windowTimings,
    recommendations: generateRecommendations(wfaMetrics)
  };
  
  fs.writeFileSync('data/wfa-analysis.json', JSON.stringify(analysisReport, null, 2) + '\n');
  console.log('\nAnalysis saved to data/wfa-analysis.json');

  // Always write the distribution, even if zero windows passed the gate
fs.writeFileSync('data/wfa-distribution.json', JSON.stringify({
    distribution, generatedAt: new Date().toISOString()
  }, null, 2) + '\n');
  log.info(`Wrote WFA distribution to data/wfa-distribution.json (${distribution.length} windows × top ${TOP_K})`);

  if (windows.length === 0) {
    log.error('No windows passed the gate. See data/wfa-distribution.json for the actual PF/PnL distribution.');
    return;
  }

  windows.sort((a, b) => a.oos.wfoe - b.oos.wfoe);
  const medianWfoe = windows[Math.floor(windows.length / 2)].oos.wfoe;

  log.info(`WFA Complete. Evaluated ${windows.length} windows. Median WFOE: ${medianWfoe.toFixed(2)}`);

  const report = {
    windows,
    summary: { medianWfoe, verdict: medianWfoe >= 0.6 ? 'PASS' : 'FAIL' },
  };
  fs.writeFileSync('data/wfa-report.json', JSON.stringify(report, null, 2) + '\n');
  log.info('Wrote WFA report to data/wfa-report.json');

  if (medianWfoe >= 0.6 && bestParamsOverall) {
    const optParams = {
      version: 7,
      strategy: "DIRECTIONAL",
      performance: {
        wfoe: medianWfoe,
        medianMonthlyEdge: 0,
        windowCount: windows.length,
      },
      params: bestParamsOverall,
      stableParams: ["ema.fast", "supertrend.multiplier"],
      generatedAt: new Date().toISOString(),
    };
    fs.writeFileSync('data/optimized-params.json', JSON.stringify(optParams, null, 2));
    log.info('Wrote optimized params to data/optimized-params.json');
  } else {
    log.warn('Median WFOE < 0.6, so optimized-params.json was NOT generated.');
  }
}

main().catch(err => {
  setLogSilent(false);
  log.error('WFA failed', { error: err.message, stack: err.stack });
});
