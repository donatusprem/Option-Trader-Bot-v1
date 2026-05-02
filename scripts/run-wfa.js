import fs from 'fs';
import path from 'path';
import { Worker } from 'worker_threads';
import os from 'os';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger, setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

const log = createLogger('WFA');

const PARAM_GRID = {
  smc: { fvgMinSize: [5, 10, 15], swingLength: [1, 3, 5] },
  vwap: { sdMultipliers: [[1,2,3], [1.5, 2.5, 3.5]] },
  rsi: { period: [10, 14], overbought: [70, 75], oversold: [25, 30] },
  supertrend: { multiplier: [2, 3] },
  ema: { fast: [9, 13], medium: [21, 26] }
};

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
                      macd: { fast: 12, slow: 26, signal: 9 }, // stable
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

async function runWorkerTask(workerScript, chunk, fromDate, toDate, workerId) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerScript, {
      env: { ...process.env, WORKER_ID: String(workerId) }
    });
    worker.postMessage({ type: 'RUN_CHUNK', workerId, chunk, fromDate, toDate });
    worker.on('message', (msg) => {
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

async function runGridParallel(combos, fromDate, toDate) {
  // Each worker loads the full 5m bank (~36MB JSON) and keeps an indicator
  // cache hot. Past 4 workers on a 17GB box the system thrashes swap and
  // throughput collapses; 4 strikes the right balance.
  const cap = Number(process.env.WFA_WORKERS) || 4;
  const numWorkers = Math.min(os.cpus().length - 1, cap);
  const chunkSize = Math.ceil(combos.length / numWorkers);
  const tasks = [];
  
  const workerScript = path.resolve('scripts/wfa-worker.js');
  
  for (let i = 0; i < numWorkers; i++) {
    const chunk = combos.slice(i * chunkSize, (i + 1) * chunkSize);
    if (chunk.length === 0) continue;
    tasks.push(runWorkerTask(workerScript, chunk, fromDate, toDate, i));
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

function percentile(xs, p) {
  if (xs.length === 0) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

async function main() {
  log.info('Starting Walk-Forward Analysis (WFA) + Optimization');

  let combos = generateCombos();
  if (Number.isFinite(COMBO_LIMIT) && COMBO_LIMIT < combos.length) {
    combos = combos.slice(0, COMBO_LIMIT);
    log.warn(`WFA_LIMIT_COMBOS=${COMBO_LIMIT} → using first ${combos.length} of full grid (smoke mode)`);
  } else {
    log.info(`Generated ${combos.length} parameter combos, running full grid search.`);
  }

  let trainStart = '2022-01-01';
  const latestDate = '2026-04-01';
  const trainMonths = 6;
  const testMonths = 1;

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

    console.log(`\n--- Window IS: ${trainStart} -> ${trainEnd} | OOS: ${trainEnd} -> ${testEnd} ---`);
    console.log(`Running ${combos.length} candidates in IS phase...`);
    const isResults = await runGridParallel(combos, trainStart, trainEnd);

    // Always record this window's distribution — gate-agnostic, ranked by raw PnL
    const byPnl = [...isResults].sort((a, b) => b.totalPnl - a.totalPnl);
    const passers = isResults.filter(r => r.score > 0);
    const pfs = isResults.map(r => r.pf);
    const pnls = isResults.map(r => r.totalPnl);

    // Aggregate gate-fail attribution + rejection counters across the grid so
    // we can see at-a-glance WHY combos failed without scanning every entry.
    const gateFailBuckets = {};
    const aggRejections = { setup: {}, engine: {} };
    for (const r of isResults) {
      if (r.gateFailReason) {
        const key = r.gateFailReason.split('(')[0];
        gateFailBuckets[key] = (gateFailBuckets[key] || 0) + 1;
      }
      if (r.rejections?.setup) {
        for (const [k, v] of Object.entries(r.rejections.setup)) {
          aggRejections.setup[k] = (aggRejections.setup[k] || 0) + v;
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

    const engine = new BacktestEngineV5(null, DirectionalStrategy);
    const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
    customConfig.indicators = { ...customConfig.indicators, ...bestIS.params };

    const oosResult = await engine.run({
      fromDate: trainEnd,
      toDate: testEnd,
      capital: 100000,
      weeklyExpiry: 'Thursday',
      customConfig,
      confluenceMode: true,
      useQLearning: true,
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

    bestParamsOverall = bestIS.params;
    trainStart = addMonths(trainStart, testMonths);
  }

  setLogSilent(false);

  // Always write the distribution, even if zero windows passed the gate
  fs.writeFileSync('data/wfa-distribution.json', JSON.stringify({
    generatedAt: new Date().toISOString(),
    config: { trainMonths, testMonths, latestDate, totalCombos: combos.length, topK: TOP_K },
    windows: distribution,
  }, null, 2));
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
  fs.writeFileSync('data/wfa-report.json', JSON.stringify(report, null, 2));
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
  log.error('WFA failed', { error: err.message, stack: err.stack });
});
