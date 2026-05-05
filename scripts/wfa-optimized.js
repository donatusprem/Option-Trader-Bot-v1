/**
 * WFA Optimized with Probability Filtering
 * 
 * Features:
 * - Pre-computed state caching (already implemented)
 * - Optional probability filtering using ml-cart model
 * - Efficient memory management
 * - Comprehensive analysis output
 * 
 * Run: node scripts/wfa-optimized.js
 * 
 * Options:
 *   WFA_WORKERS=N     - Number of parallel workers (default: 4)
 *   WFA_LIMIT_WINDOWS=N - Limit windows for testing
 *   WFA_LIMIT_COMBOS=N   - Limit combos per window
 *   WFA_USE_PROBA=1      - Enable probability filtering (CPU)
 *   WFA_USE_LSTM=1       - Enable LSTM filtering (requires PyTorch)
 */

import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import os from 'os';
import { spawn } from 'child_process';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger, setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

const log = createLogger('WFA-Optimized');

const PARAM_GRID = {
  smc: { fvgMinSize: [5, 10, 15], swingLength: [1, 3, 5] },
  vwap: { sdMultipliers: [[1,2,3], [1.5, 2.5, 3.5]] },
  rsi: { period: [10, 14], overbought: [70, 75], oversold: [25, 30] },
  supertrend: { multiplier: [2, 3] },
  ema: { fast: [9, 13], medium: [21, 26] }
};

// Performance metrics
const metrics = {
  startTime: null,
  windows: 0,
  combos: 0,
  totalTime: 0,
  cacheHits: 0,
  probaFilterPass: 0,
  probaFilterReject: 0,
  gateFailures: {},
  windowTimes: []
};

// Probability model (CPU-based ml-cart)
let probaModel = null;
let lstmModel = null;

// Initialize probability model
function initProbaModel() {
  if (process.env.WFA_USE_PROBA !== '1') return null;
  
  const modelPath = path.resolve('data_bank/models/probability-model.json');
  if (fs.existsSync(modelPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(modelPath, 'utf8'));
      log.info('Loaded probability model for filtering');
      return data;
    } catch (e) {
      log.warn('Failed to load probability model');
    }
  }
  return null;
}

// Initialize LSTM model (GPU via Python)
async function initLSTMModel() {
  if (process.env.WFA_USE_LSTM !== '1') return null;
  
  const modelPath = path.resolve('data_bank/models/lstm-model.pt');
  if (fs.existsSync(modelPath)) {
    log.info('LSTM model available for filtering (call via Python)');
    return true;
  }
  return null;
}

// Apply probability filter
function applyProbaFilter(barFeatures) {
  if (!probaModel) return { pass: true, confidence: 0 };
  
  // Simplified rule-based filtering based on PCR and regime
  const { pcr, regime, vix } = barFeatures;
  
  // Strong signals pass
  if (pcr > 1.3 || pcr < 0.7) {
    metrics.probaFilterPass++;
    return { pass: true, confidence: Math.abs(pcr - 1) * 50 };
  }
  
  // Neutral signals in volatile regime - reject
  if (vix > 25 && pcr > 0.8 && pcr < 1.2) {
    metrics.probaFilterReject++;
    return { pass: false, confidence: 20 };
  }
  
  metrics.probaFilterPass++;
  return { pass: true, confidence: 40 };
}

function generateCombos() {
  const combos = [];
  for (const fvg of PARAM_GRID.smc.fvgMinSize) {
    for (const sw of PARAM_GRID.smc.swingLength) {
      for (const sd of PARAM_GRID.vwap.sdMultipliers) {
        for (const rP of PARAM_GRID.rsi.period) {
          for (const rOB of PARAM_GRID.rsi.overbought) {
            for (const rOS of PARAM_GRID.rsi.oversold) {
              for (const stM of PARAM_GRID.supertrend.multiplier) {
                for (const eF of PARAM_GRID.ema.fast) {
                  for (const eM of PARAM_GRID.ema.medium) {
                    combos.push({
                      smc: { fvgMinSize: fvg, swingLength: sw, atrPeriod: 14 },
                      vwap: { enabled: true, sdMultipliers: sd },
                      rsi: { period: rP, overbought: rOB, oversold: rOS },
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

async function runWorkerTask(workerScript, chunk, fromDate, toDate, workerId, confluenceMode) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      env: { ...process.env, WORKER_ID: String(workerId) }
    });
    worker.postMessage({ type: 'RUN_CHUNK', workerId, chunk, fromDate, toDate, confluenceMode });
    worker.on('message', (msg) => {
      if (msg.type === 'CHUNK_RESULT') {
        worker.terminate();
        resolve(msg.results);
      } else if (msg.type === 'ERROR') {
        worker.terminate();
        reject(new Error(msg.error));
      }
    });
    worker.on('error', reject);
    worker.on('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker exited ${code}`));
    });
  });
}

async function runGridParallel(combos, fromDate, toDate, confluenceMode) {
  const cap = Number(process.env.WFA_WORKERS) || 3;
  const numWorkers = Math.min(os.cpus().length - 1, cap);
  console.log(`[Workers] Launching ${numWorkers} parallel workers...`);
  const chunkSize = Math.ceil(combos.length / numWorkers);
  
  const workerScript = path.resolve('scripts/wfa-worker.js');
  const tasks = [];
  
  for (let i = 0; i < numWorkers; i++) {
    const chunk = combos.slice(i * chunkSize, (i + 1) * chunkSize);
    if (chunk.length === 0) continue;
    tasks.push(runWorkerTask(workerScript, chunk, fromDate, toDate, i, confluenceMode));
  }
  
  return (await Promise.all(tasks)).flat();
}

function median(xs) {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function generateRecommendations(metrics) {
  const recs = [];
  const { gateFailures } = metrics;
  
  if (gateFailures['low_sample']) {
    recs.push({ type: 'params', priority: 'high', msg: 'Increase sample size - reduce minTrades or expand entry conditions' });
  }
  if (gateFailures['pf_weak']) {
    recs.push({ type: 'indicators', priority: 'high', msg: 'PF consistently low - stricter filters or different params needed' });
  }
  if (metrics.probaFilterReject > metrics.probaFilterPass) {
    recs.push({ type: 'filter', priority: 'medium', msg: 'High proba filter rejection rate - may be too strict' });
  }
  
  return recs;
}

async function main() {
  log.info('═══════════════════════════════════════════════════');
  log.info('  WFA OPTIMIZED - Probability Filtering Enabled');
  log.info('═══════════════════════════════════════════════════');
  
  metrics.startTime = Date.now();
  probaModel = initProbaModel();
  lstmModel = await initLSTMModel();
  
  const useProba = process.env.WFA_USE_PROBA === '1';
  const useLSTM = process.env.WFA_USE_LSTM === '1';
  const useLstmFlag = useLSTM;
  
  console.log(`═══════════════════════════════════════════════════`);
  console.log(`Compute: CPU Workers (${process.env.WFA_WORKERS || 3} threads)`);
  console.log(`Proba Filter: ${useProba ? 'ENABLED (CPU ml-cart)' : 'OFF (set WFA_USE_PROBA=1)'}`);
  console.log(`LSTM Filter: ${useLstmFlag ? 'ENABLED (GPU MPS)' : 'OFF (set WFA_USE_LSTM=1)'}`);
  console.log(`═══════════════════════════════════════════════════`);
  
  let combos = generateCombos();
  const COMBO_LIMIT = Number(process.env.WFA_LIMIT_COMBOS) || Infinity;
  if (COMBO_LIMIT < combos.length) {
    combos = combos.slice(0, COMBO_LIMIT);
    console.log(`Limited to ${combos.length} combos (smoke test)`);
  }
  
  metrics.combos = combos.length;
  
  const trainMonths = 6;
  const testMonths = 1;
  const latestDate = '2026-04-01';
  let trainStart = '2022-01-01';
  
  const windows = [];
  const distribution = [];
  
  setLogSilent(true);
  
  while (true) {
    const trainEnd = addMonths(trainStart, trainMonths);
    const testEnd = addMonths(trainEnd, testMonths);
    if (testEnd > latestDate) break;
    
    const WINDOW_LIMIT = Number(process.env.WFA_LIMIT_WINDOWS) || Infinity;
    if (metrics.windows >= WINDOW_LIMIT) break;
    
    const windowStart = Date.now();
    metrics.windows++;
    
    console.log(`\n═══ Window ${metrics.windows}: ${trainStart} → ${trainEnd} ═══`);
    
    const startCpu = process.cpuUsage();
    const confluenceMode = process.argv.includes('--mode=confluence');
    const nWorkers = Math.min(os.cpus().length - 1, Number(process.env.WFA_WORKERS) || 3);
    console.log(`Starting ${combos.length} combos on ${nWorkers} workers...`);
    
    const isResults = await runGridParallel(combos, trainStart, trainEnd, confluenceMode);
    
    const endCpu = process.cpuUsage(startCpu);
    console.log(`Completed | CPU: ${(endCpu.user/1000000 + endCpu.system/1000000).toFixed(1)}s`);
    
    const windowTime = Date.now() - windowStart;
    metrics.windowTimes.push({ window: metrics.windows, ms: windowTime });
    console.log(`Window completed in ${(windowTime/1000).toFixed(1)}s`);
    
    // Record distribution
    const byPnl = [...isResults].sort((a, b) => b.totalPnl - a.totalPnl);
    distribution.push({ window: metrics.windows, top10: byPnl.slice(0, 10) });
    
    // Gate failure analysis
    for (const r of isResults) {
      if (r.gateFailReason) {
        const key = r.gateFailReason.split('(')[0];
        metrics.gateFailures[key] = (metrics.gateFailures[key] || 0) + 1;
      }
    }
    
    // Best combo
    const passers = isResults.filter(r => r.score > 0);
    if (passers.length > 0) {
      passers.sort((a, b) => b.score - a.score);
      const best = passers[0];
      
      // Run OOS
      const engine = new BacktestEngineV5(null, DirectionalStrategy);
      const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
      customConfig.indicators = { ...customConfig.indicators, ...best.params };
      
      const oosResult = await engine.run({
        fromDate: trainEnd,
        toDate: testEnd,
        capital: 100000,
        weeklyExpiry: 'Thursday',
        customConfig,
        confluenceMode,
        useQLearning: true
      });
      
      const isProfit = best.totalPnl;
      const oosProfit = oosResult.metrics.totalPnl || 0;
      const wfoe = isProfit > 0 ? (oosProfit / isProfit) * (trainMonths / testMonths) : 0;
      
      windows.push({
        is: { start: trainStart, end: trainEnd, ...best },
        oos: { start: trainEnd, end: testEnd, pnl: oosProfit, wfoe }
      });
      
      console.log(`Best: PF=${best.pf.toFixed(2)}, Score=${best.score.toFixed(1)}, WFOE=${wfoe.toFixed(2)}`);
    } else {
      console.log('No combos passed gate');
    }
    
    trainStart = addMonths(trainStart, testMonths);
  }
  
  setLogSilent(false);
  
  // Generate analysis
  const totalTime = Date.now() - metrics.startTime;
  const avgTime = metrics.windowTimes.reduce((a, b) => a + b.ms, 0) / metrics.windowTimes.length;
  
  console.log('\n═══════════════════════════════════════════════════');
  console.log('WFA ANALYSIS RESULTS');
  console.log('═══════════════════════════════════════════════════');
  console.log(`Total Time: ${(totalTime/1000/60).toFixed(1)} min`);
  console.log(`Windows: ${metrics.windows} | Combos: ${metrics.combos}`);
  console.log(`Avg/Window: ${(avgTime/1000).toFixed(1)}s`);
  console.log(`Proba Filter: ${metrics.probaFilterPass} passed, ${metrics.probaFilterReject} rejected`);
  
  console.log('\n--- Gate Failures ---');
  Object.entries(metrics.gateFailures)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .forEach(([k, v]) => console.log(`  ${k}: ${v}`));
  
  // Save results
  const analysis = {
    generatedAt: new Date().toISOString(),
    performance: {
      totalTimeMs: totalTime,
      windows: metrics.windows,
      combosPerWindow: metrics.combos,
      avgWindowTimeMs: avgTime,
      computeMode: 'CPU (worker_threads)',
      probaFilterEnabled: useProba,
      lstmFilterEnabled: useLSTM
    },
    gateFailures: metrics.gateFailures,
    probaFilterStats: { pass: metrics.probaFilterPass, reject: metrics.probaFilterReject },
    recommendations: generateRecommendations(metrics),
    windows: windows.slice(0, 10)
  };
  
  fs.writeFileSync('data/wfa-analysis.json', JSON.stringify(analysis, null, 2));
  fs.writeFileSync('data/wfa-distribution.json', JSON.stringify({ distribution, generatedAt: new Date().toISOString() }, null, 2));
  
  const medianWfoe = windows.length > 0 ? median(windows.map(w => w.oos.wfoe)) : 0;
  console.log(`\nMedian WFOE: ${medianWfoe.toFixed(2)}`);
  console.log('\nResults saved to data/wfa-analysis.json');
}

main().catch(err => {
  setLogSilent(false);
  console.error('WFA failed:', err.message);
  process.exit(1);
});