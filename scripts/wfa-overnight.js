#!/usr/bin/env node
/**
 * WFA Overnight — Full Walk-Forward Analysis across ALL strategies.
 *
 * Runs WFA in 4 modes sequentially, archives results, produces a
 * consolidated comparison report. Designed to run unattended overnight.
 *
 * Modes tested:
 *   A. BASELINE      — Directional + fii-only macro (default WFA)
 *   B. RICH_MACRO    — Directional + full composite macro (USD/INR, breadth, oil/gold)
 *   C. TREND_CONT    — Directional + trend-continuation momentum setups
 *   D. RANGE_REV     — Directional + range-reversion buy-side fade
 *
 * Every mode:
 *   - Full grid (no WFA_LIMIT_COMBOS / WFA_LIMIT_WINDOWS)
 *   - Comprehensive logging to logs/wfa-overnight-<ts>.log (timestamped, JSON-structured)
 *   - Archives output to data/overnight/<mode>/
 *   - Progress tracking + estimated time remaining
 *   - Bottleneck detection (memory, CPU, window timing variance)
 *
 * Usage:
 *   node scripts/wfa-overnight.js                     # all 4 modes, full grid
 *   node scripts/wfa-overnight.js --smoke             # quick sanity (8 combos × 2 windows)
 *   node scripts/wfa-overnight.js --modes=A,B         # only specific modes
 *   node scripts/wfa-overnight.js --workers=3          # override worker count
 *   node scripts/wfa-overnight.js --bypass-regime      # bypass regime gate (ST-flip only)
 *   node scripts/wfa-overnight.js --confluence         # confluence mode
 *
 * Output:
 *   logs/wfa-overnight-<ts>.log        — full timestamped log
 *   data/overnight/<mode>/             — per-mode WFA artifacts
 *   data/overnight/comparison.json     — side-by-side comparison
 *   data/overnight/summary.txt         — human-readable final summary
 *
 * Designed for: npm run wfa:overnight
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { snapshot, restoreSnapshot } from './lib/model-snapshot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ─── Configuration ─────────────────────────────────────────────────────────

const MODE_DEFS = {
  A: {
    name: 'BASELINE',
    label: 'Directional + FII-only macro',
    env: {},
    args: [],
  },
  B: {
    name: 'RICH_MACRO',
    label: 'Directional + Rich composite macro',
    env: { WFA_MACRO_RICH: '1' },
    args: [],
  },
  C: {
    name: 'TREND_CONT',
    label: 'Directional + Trend-continuation momentum',
    env: { WFA_TREND_CONT: '1', WFA_TREND_CFG: '{"atrMult":1.0,"rrTarget":3.0}' },
    args: [],
  },
  D: {
    name: 'RANGE_REV',
    label: 'Directional + Range-reversion buy-side fade',
    env: { WFA_RANGE_REVERSION: '1' },
    args: [],
  },
};

// ─── CLI Parsing ───────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = {
    smoke: false,
    modes: ['A', 'B', 'C', 'D'],
    workers: null,
    bypassRegime: false,
    confluence: false,
  };
  for (const arg of argv) {
    if (arg === '--smoke') opts.smoke = true;
    else if (arg === '--bypass-regime') opts.bypassRegime = true;
    else if (arg === '--confluence') opts.confluence = true;
    else if (arg.startsWith('--modes=')) {
      opts.modes = arg.slice('--modes='.length).split(',').map(s => s.trim().toUpperCase());
    }
    else if (arg.startsWith('--workers=')) {
      opts.workers = parseInt(arg.slice('--workers='.length), 10);
    }
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));

// ─── Logging ───────────────────────────────────────────────────────────────

const RUN_TS = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, `wfa-overnight-${RUN_TS}.log`);
const OVERNIGHT_DIR = path.join(ROOT, 'data', 'overnight');

fs.mkdirSync(LOG_DIR, { recursive: true });
fs.mkdirSync(OVERNIGHT_DIR, { recursive: true });

// Dual-write: console + file
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });

function log(level, component, message, data = null) {
  const ts = new Date().toISOString();
  const entry = {
    ts,
    level,
    component,
    message,
    ...(data ? { data } : {}),
  };
  const line = JSON.stringify(entry);
  logStream.write(line + '\n');

  // Console: human-readable
  const icon = level === 'ERROR' ? '❌' : level === 'WARN' ? '⚠️' : level === 'PERF' ? '⏱' : 'ℹ️';
  const consoleMsg = `${ts.slice(11, 19)} ${icon} [${component}] ${message}`;
  if (data && Object.keys(data).length <= 5) {
    console.log(consoleMsg, JSON.stringify(data));
  } else {
    console.log(consoleMsg);
  }
}

function banner(text) {
  const bar = '═'.repeat(70);
  const msg = `\n${bar}\n  ${text}\n${bar}`;
  console.log(msg);
  logStream.write(JSON.stringify({ ts: new Date().toISOString(), level: 'BANNER', message: text }) + '\n');
}

// ─── System diagnostics ────────────────────────────────────────────────────

function getSystemInfo() {
  const cpus = os.cpus();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  return {
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model,
    cpuCount: cpus.length,
    totalMemGB: (totalMem / 1e9).toFixed(1),
    freeMemGB: (freeMem / 1e9).toFixed(1),
    memUsagePct: ((1 - freeMem / totalMem) * 100).toFixed(1),
    nodeVersion: process.version,
    loadAvg: os.loadavg().map(v => v.toFixed(2)),
  };
}

function checkBottlenecks() {
  const freeMem = os.freemem();
  const totalMem = os.totalmem();
  const memPct = (1 - freeMem / totalMem) * 100;
  const loadAvg = os.loadavg()[0];
  const cpuCount = os.cpus().length;

  const warnings = [];
  if (memPct > 85) {
    warnings.push(`HIGH_MEMORY: ${memPct.toFixed(1)}% used (${(freeMem / 1e9).toFixed(1)}GB free)`);
  }
  if (memPct > 95) {
    warnings.push(`CRITICAL_MEMORY: ${memPct.toFixed(1)}% — risk of OOM/thrashing`);
  }
  if (loadAvg > cpuCount * 1.5) {
    warnings.push(`HIGH_CPU_LOAD: load=${loadAvg.toFixed(1)}, cores=${cpuCount}`);
  }
  return { memPct, loadAvg, freeMemGB: (freeMem / 1e9).toFixed(2), warnings };
}

// Determine optimal worker count based on real‑time system load
function determineWorkerCount() {
  const maxWorkers = opts.workers || 2;
  const load = os.loadavg()[0];
  const freeGb = os.freemem() / (1024 ** 3);
  const loadHigh = Number(process.env.WFA_LOAD_HIGH ?? 6);
  const loadMedium = Number(process.env.WFA_LOAD_MEDIUM ?? 4);
  const memLow = Number(process.env.WFA_MEM_LOW_GB ?? 0.5);
  let workers = maxWorkers;
  if (load >= loadHigh || freeGb < memLow) {
    workers = 1;
  } else if (load >= loadMedium) {
    workers = Math.min(2, maxWorkers);
  }
  return Math.max(1, workers);
}

// ─── WFA archive helpers ───────────────────────────────────────────────────

const ARCHIVE_FILES = [
  'data/optimized-params.json',
  'data/wfa-report.json',
  'data/wfa-distribution.json',
  'data/wfa-analysis.json',
];

function archiveResults(targetDir) {
  fs.mkdirSync(targetDir, { recursive: true });
  const archived = [];
  for (const rel of ARCHIVE_FILES) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(targetDir, path.basename(rel));
      fs.copyFileSync(src, dst);
      archived.push(rel);
    }
  }
  return archived;
}

function readJson(fp) {
  try { return JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return null; }
}

function summariseMode(label, archiveDir) {
  const opt = readJson(path.join(archiveDir, 'optimized-params.json'));
  const report = readJson(path.join(archiveDir, 'wfa-report.json'));
  const analysis = readJson(path.join(archiveDir, 'wfa-analysis.json'));
  const dist = readJson(path.join(archiveDir, 'wfa-distribution.json'));

  const verdict = report?.summary?.verdict || (opt ? 'PASS' : 'FAIL');
  const wfoe = report?.summary?.medianWfoe ?? opt?.performance?.wfoe ?? null;
  const windows = report?.windows ?? [];
  const meanOosPf = windows.length
    ? +(windows.reduce((s, w) => s + (w.oos?.pf || 0), 0) / windows.length).toFixed(3)
    : null;
  const meanOosPnl = windows.length
    ? +(windows.reduce((s, w) => s + (w.oos?.pnl || 0), 0) / windows.length).toFixed(0)
    : null;
  const totalOosPnl = windows.length
    ? windows.reduce((s, w) => s + (w.oos?.pnl || 0), 0)
    : null;
  const totalOosTrades = windows.length
    ? windows.reduce((s, w) => s + (w.oos?.trades || 0), 0)
    : null;
  const totalIsTrades = windows.length
    ? windows.reduce((s, w) => s + (w.is?.trades || 0), 0)
    : null;
  const meanIsPf = windows.length
    ? +(windows.reduce((s, w) => s + (w.is?.pf || 0), 0) / windows.length).toFixed(3)
    : null;

  const totalEvals = analysis?.performance?.totalEvaluations ?? null;
  const totalTimeMin = analysis?.performance?.totalTimeMinutes ?? null;
  const avgWindowTimeSec = analysis?.performance?.avgWindowTimeMs
    ? (analysis.performance.avgWindowTimeMs / 1000).toFixed(1) : null;
  const avgTimePerComboMs = analysis?.performance?.avgTimePerComboMs ?? null;

  // Gate failure breakdown
  const gateFailures = analysis?.gateFailures ?? {};
  const topGateFail = Object.entries(gateFailures).sort((a, b) => b[1] - a[1]).slice(0, 3);

  // Rejection breakdown
  const rejections = analysis?.rejections ?? {};
  const topRejections = Object.entries(rejections).sort((a, b) => b[1] - a[1]).slice(0, 3);

  // Distribution stats
  const distWindows = dist?.distribution?.length ?? 0;
  const distPfMedians = dist?.distribution?.map(w => w.summary?.pfMedian).filter(Boolean) ?? [];
  const overallPfMedian = distPfMedians.length
    ? +(distPfMedians.reduce((a, b) => a + b, 0) / distPfMedians.length).toFixed(3)
    : null;

  // Window timing variance (bottleneck detection)
  const windowTimings = analysis?.windowTimings ?? [];
  const timingMs = windowTimings.map(w => w.timeMs);
  const timingVariance = timingMs.length >= 2
    ? {
        min: Math.min(...timingMs),
        max: Math.max(...timingMs),
        ratio: +(Math.max(...timingMs) / Math.min(...timingMs)).toFixed(2),
      }
    : null;

  // Recommendations
  const recommendations = analysis?.recommendations ?? [];

  return {
    label,
    verdict,
    wfoe,
    windowsPassed: windows.length,
    distWindows,
    meanIsPf,
    meanOosPf,
    meanOosPnl,
    totalOosPnl,
    totalOosTrades,
    totalIsTrades,
    totalEvals,
    totalTimeMin: totalTimeMin ? +totalTimeMin.toFixed(1) : null,
    avgWindowTimeSec,
    avgTimePerComboMs,
    overallPfMedian,
    topGateFail,
    topRejections,
    timingVariance,
    recommendations,
    bestParams: opt?.params ?? null,
  };
}

// ─── WFA Runner ────────────────────────────────────────────────────────────

function spawnWfa(modeName, envOverrides, wfaArgs, modeLogFile) {
  return new Promise((resolve, reject) => {
    const fullEnv = { ...process.env, ...envOverrides };

    // Apply global overrides
    if (opts.workers) fullEnv.WFA_WORKERS = String(opts.workers);
    if (opts.smoke) {
      fullEnv.WFA_LIMIT_COMBOS = fullEnv.WFA_LIMIT_COMBOS || '8';
      fullEnv.WFA_LIMIT_WINDOWS = fullEnv.WFA_LIMIT_WINDOWS || '2';
    }

    const allArgs = [...wfaArgs];
    if (opts.bypassRegime) allArgs.push('--bypass-regime');
    if (opts.confluence) allArgs.push('--mode=confluence');

    const logFd = fs.openSync(modeLogFile, 'w');

    log('INFO', modeName, `Spawning WFA process`, {
      env: envOverrides,
      args: allArgs,
      smoke: opts.smoke,
      workers: fullEnv.WFA_WORKERS || '(default)',
    });

    const cp = spawn('node', [path.join(ROOT, 'scripts/run-wfa.js'), ...allArgs], {
      stdio: ['ignore', logFd, logFd],
      env: fullEnv,
      cwd: ROOT,
    });

    // Periodic progress check
    const progressInterval = setInterval(() => {
      const health = checkBottlenecks();
      if (health.warnings.length > 0) {
        for (const w of health.warnings) {
          log('WARN', modeName, `Bottleneck detected: ${w}`);
        }
      }
      // Check log file size for activity indicator
      try {
        const stat = fs.statSync(modeLogFile);
        log('PERF', modeName, `Progress check`, {
          logSizeKB: (stat.size / 1024).toFixed(0),
          memFreeGB: health.freeMemGB,
          memUsagePct: health.memPct.toFixed(1),
          loadAvg: health.loadAvg.toFixed(2),
        });
      } catch { /* ignore */ }
    }, 120_000); // every 2 minutes

    cp.on('close', (code) => {
      clearInterval(progressInterval);
      fs.closeSync(logFd);
      if (code === 0) {
        log('INFO', modeName, 'WFA process completed successfully');
        resolve(true);
      } else {
        log('ERROR', modeName, `WFA process exited with code ${code}`);
        resolve(false);
      }
    });

    cp.on('error', (err) => {
      clearInterval(progressInterval);
      fs.closeSync(logFd);
      log('ERROR', modeName, `WFA process error: ${err.message}`);
      resolve(false);
    });
  });
}

// ─── Comparison Report ─────────────────────────────────────────────────────

function generateComparison(results) {
  const comparison = {
    generatedAt: new Date().toISOString(),
    runId: RUN_TS,
    system: getSystemInfo(),
    opts: {
      smoke: opts.smoke,
      modes: opts.modes,
      bypassRegime: opts.bypassRegime,
      confluence: opts.confluence,
      workers: opts.workers,
    },
    results: {},
    ranking: [],
    diagnosis: [],
  };

  // Populate results
  for (const [modeKey, result] of Object.entries(results)) {
    comparison.results[modeKey] = result;
  }

  // Rank by WFOE (higher is better, null sorts last)
  comparison.ranking = Object.entries(results)
    .map(([key, r]) => ({
      mode: key,
      label: r.label,
      wfoe: r.wfoe,
      verdict: r.verdict,
      totalOosPnl: r.totalOosPnl,
      meanOosPf: r.meanOosPf,
      windowsPassed: r.windowsPassed,
    }))
    .sort((a, b) => {
      if (a.wfoe == null && b.wfoe == null) return 0;
      if (a.wfoe == null) return 1;
      if (b.wfoe == null) return -1;
      return b.wfoe - a.wfoe;
    });

  // Generate diagnosis (why is the bot performing poorly?)
  const allGateFailures = {};
  const allRejections = {};
  let totalWindowsTested = 0;
  let totalWindowsPassed = 0;

  for (const r of Object.values(results)) {
    totalWindowsTested += r.distWindows || 0;
    totalWindowsPassed += r.windowsPassed || 0;
    for (const [k, v] of (r.topGateFail || [])) {
      allGateFailures[k] = (allGateFailures[k] || 0) + v;
    }
    for (const [k, v] of (r.topRejections || [])) {
      allRejections[k] = (allRejections[k] || 0) + v;
    }
  }

  // Diagnostic findings
  if (totalWindowsPassed === 0) {
    comparison.diagnosis.push({
      severity: 'CRITICAL',
      finding: 'ZERO windows passed gates across ALL strategy modes',
      detail: 'No optimized params could be generated. The strategy has no statistical edge in any mode tested.',
      action: 'Fundamental strategy redesign needed. Check if regime gate is too strict, or if the signal has no edge.',
    });
  } else if (totalWindowsPassed < totalWindowsTested * 0.1) {
    comparison.diagnosis.push({
      severity: 'HIGH',
      finding: `Only ${totalWindowsPassed}/${totalWindowsTested} windows passed (${(totalWindowsPassed/totalWindowsTested*100).toFixed(1)}%)`,
      detail: 'Very low pass rate indicates the strategy is fragile — works in narrow conditions only.',
      action: 'Investigate which market regimes produce passing windows. Consider time-of-year effects.',
    });
  }

  const dominantGate = Object.entries(allGateFailures).sort((a, b) => b[1] - a[1])[0];
  if (dominantGate) {
    comparison.diagnosis.push({
      severity: 'HIGH',
      finding: `Dominant gate failure: "${dominantGate[0]}" (${dominantGate[1]} occurrences)`,
      detail: 'This is the #1 reason combos fail the quality gates.',
      action: dominantGate[0].includes('low_sample') || dominantGate[0].includes('gate_failed')
        ? 'Strategy generates too few trades — loosen entry conditions or reduce MIN_TRADES.'
        : dominantGate[0].includes('pf')
        ? 'Profit factor consistently below threshold — signal quality is poor.'
        : `Investigate the "${dominantGate[0]}" gate failure pattern.`,
    });
  }

  const dominantRejection = Object.entries(allRejections).sort((a, b) => b[1] - a[1])[0];
  if (dominantRejection) {
    comparison.diagnosis.push({
      severity: 'MEDIUM',
      finding: `Top rejection reason: "${dominantRejection[0]}" (${dominantRejection[1]} occurrences)`,
      detail: 'This filter blocks the most potential setups from becoming trades.',
      action: dominantRejection[0].includes('regime')
        ? 'Regime gate is very aggressive — most bars classified as non-tradeable.'
        : `Review if "${dominantRejection[0]}" is too strict.`,
    });
  }

  // Check for overfitting (IS >> OOS divergence)
  for (const [key, r] of Object.entries(results)) {
    if (r.meanIsPf && r.meanOosPf && r.meanIsPf > 0 && r.meanOosPf > 0) {
      const divergence = r.meanIsPf / r.meanOosPf;
      if (divergence > 3) {
        comparison.diagnosis.push({
          severity: 'HIGH',
          finding: `${r.label}: IS PF (${r.meanIsPf}) >> OOS PF (${r.meanOosPf}), ratio ${divergence.toFixed(1)}x`,
          detail: 'Large in-sample vs out-of-sample divergence suggests overfitting.',
          action: 'Reduce parameter grid granularity. Increase train window. Add regularization to scoring.',
        });
      }
    }
  }

  // Bottleneck analysis from timing variance
  for (const [key, r] of Object.entries(results)) {
    if (r.timingVariance && r.timingVariance.ratio > 5) {
      comparison.diagnosis.push({
        severity: 'MEDIUM',
        finding: `${r.label}: Window timing variance ${r.timingVariance.ratio}x (min=${r.timingVariance.min}ms, max=${r.timingVariance.max}ms)`,
        detail: 'Large variance suggests some windows hit data-loading or memory bottlenecks.',
        action: 'Check if specific date ranges have more data. Consider pre-loading data before WFA.',
      });
    }
  }

  return comparison;
}

function generateHumanSummary(comparison) {
  const lines = [];
  lines.push('╔══════════════════════════════════════════════════════════════════════╗');
  lines.push('║         WFA OVERNIGHT — COMPLETE RESULTS SUMMARY                    ║');
  lines.push('╚══════════════════════════════════════════════════════════════════════╝');
  lines.push('');
  lines.push(`Run ID:     ${comparison.runId}`);
  lines.push(`Generated:  ${comparison.generatedAt}`);
  lines.push(`System:     ${comparison.system.cpuModel} (${comparison.system.cpuCount} cores, ${comparison.system.totalMemGB}GB RAM)`);
  lines.push(`Node:       ${comparison.system.nodeVersion}`);
  lines.push('');

  // Ranking table
  lines.push('┌─────────────────────────────────────────────────────────────────────┐');
  lines.push('│  STRATEGY RANKING (by WFOE)                                         │');
  lines.push('├──────────┬───────────┬──────┬─────────┬─────────┬───────────────────┤');
  lines.push('│ Rank     │ Mode      │ WFOE │ Verdict │ OOS PnL │ OOS PF            │');
  lines.push('├──────────┼───────────┼──────┼─────────┼─────────┼───────────────────┤');
  for (let i = 0; i < comparison.ranking.length; i++) {
    const r = comparison.ranking[i];
    const wfoe = r.wfoe != null ? r.wfoe.toFixed(2) : 'N/A';
    const pnl = r.totalOosPnl != null ? `₹${r.totalOosPnl.toLocaleString()}` : 'N/A';
    const pf = r.meanOosPf != null ? r.meanOosPf.toFixed(2) : 'N/A';
    lines.push(`│ #${i + 1}       │ ${r.mode.padEnd(9)} │ ${wfoe.padEnd(4)} │ ${r.verdict.padEnd(7)} │ ${pnl.padEnd(7)} │ ${pf.padEnd(17)} │`);
  }
  lines.push('└──────────┴───────────┴──────┴─────────┴─────────┴───────────────────┘');
  lines.push('');

  // Per-mode details
  for (const [key, r] of Object.entries(comparison.results)) {
    lines.push(`━━━ ${r.label} (${key}) ━━━`);
    lines.push(`  Verdict:          ${r.verdict}`);
    lines.push(`  WFOE:             ${r.wfoe != null ? r.wfoe.toFixed(3) : 'N/A'}`);
    lines.push(`  Windows:          ${r.windowsPassed} passed / ${r.distWindows} tested`);
    lines.push(`  IS Trades:        ${r.totalIsTrades ?? 'N/A'}`);
    lines.push(`  IS PF (mean):     ${r.meanIsPf ?? 'N/A'}`);
    lines.push(`  OOS Trades:       ${r.totalOosTrades ?? 'N/A'}`);
    lines.push(`  OOS PF (mean):    ${r.meanOosPf ?? 'N/A'}`);
    lines.push(`  OOS PnL (total):  ${r.totalOosPnl != null ? `₹${r.totalOosPnl.toLocaleString()}` : 'N/A'}`);
    lines.push(`  OOS PnL (mean):   ${r.meanOosPnl != null ? `₹${r.meanOosPnl.toLocaleString()}` : 'N/A'}`);
    lines.push(`  Total Evals:      ${r.totalEvals ?? 'N/A'}`);
    lines.push(`  Total Time:       ${r.totalTimeMin ?? 'N/A'} min`);
    lines.push(`  Avg/Window:       ${r.avgWindowTimeSec ?? 'N/A'} sec`);
    lines.push(`  Avg/Combo:        ${r.avgTimePerComboMs ?? 'N/A'} ms`);
    if (r.topGateFail?.length) {
      lines.push(`  Top Gate Fails:   ${r.topGateFail.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    if (r.topRejections?.length) {
      lines.push(`  Top Rejections:   ${r.topRejections.map(([k, v]) => `${k}=${v}`).join(', ')}`);
    }
    if (r.recommendations?.length) {
      lines.push(`  Recommendations:`);
      for (const rec of r.recommendations) {
        lines.push(`    [${rec.priority}] ${rec.message || rec.msg}`);
      }
    }
    lines.push('');
  }

  // Diagnosis
  if (comparison.diagnosis.length > 0) {
    lines.push('╔══════════════════════════════════════════════════════════════════════╗');
    lines.push('║  DIAGNOSTIC FINDINGS — WHY IS THE BOT UNDERPERFORMING?             ║');
    lines.push('╚══════════════════════════════════════════════════════════════════════╝');
    lines.push('');
    for (const d of comparison.diagnosis) {
      lines.push(`  [${d.severity}] ${d.finding}`);
      lines.push(`    Detail: ${d.detail}`);
      lines.push(`    Action: ${d.action}`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

// ─── Main ──────────────────────────────────────────────────────────────────

async function main() {
  const startTime = Date.now();

  banner(`WFA OVERNIGHT — ${new Date().toISOString().slice(0, 19)}`);
  banner(`Config: modes=${opts.modes.join(',')} | smoke=${opts.smoke} | bypass=${opts.bypassRegime} | confluence=${opts.confluence}`);

  // Log system info
  const sysInfo = getSystemInfo();
  log('INFO', 'SYSTEM', 'System diagnostics', sysInfo);
  console.log(`  CPU: ${sysInfo.cpuModel} × ${sysInfo.cpuCount}`);
  console.log(`  RAM: ${sysInfo.freeMemGB}GB free / ${sysInfo.totalMemGB}GB total (${sysInfo.memUsagePct}% used)`);
  console.log(`  Node: ${sysInfo.nodeVersion}`);
  console.log(`  Log: ${LOG_FILE}`);

  // Validate modes
  const validModes = opts.modes.filter(m => MODE_DEFS[m]);
  if (validModes.length === 0) {
    log('ERROR', 'MAIN', `No valid modes specified. Valid: ${Object.keys(MODE_DEFS).join(',')}`);
    process.exit(1);
  }
  if (validModes.length !== opts.modes.length) {
    log('WARN', 'MAIN', `Invalid modes ignored: ${opts.modes.filter(m => !MODE_DEFS[m]).join(',')}`);
  }

  // Snapshot current models
  banner('STEP 0: Snapshot current models');
  const snap = snapshot({ label: 'wfa-overnight' });
  log('INFO', 'SNAPSHOT', `Backed up to ${snap.dir}`, { present: snap.present, missing: snap.missing });

  // Run each mode
  const modeResults = {};
  const modeTimes = {};

  for (let i = 0; i < validModes.length; i++) {
    const modeKey = validModes[i];
    const modeDef = MODE_DEFS[modeKey];
    const modeStart = Date.now();
    const modeArchiveDir = path.join(OVERNIGHT_DIR, modeDef.name.toLowerCase());
    const modeLogFile = path.join(LOG_DIR, `wfa-overnight-${RUN_TS}-${modeDef.name.toLowerCase()}.log`);

    banner(`MODE ${i + 1}/${validModes.length}: ${modeDef.name} — ${modeDef.label}`);

    // Pre-run health check
    const preHealth = checkBottlenecks();
    log('INFO', modeDef.name, 'Pre-run health check', {
      freeMemGB: preHealth.freeMemGB,
      memPct: preHealth.memPct.toFixed(1),
      loadAvg: preHealth.loadAvg.toFixed(2),
    });
    if (preHealth.warnings.length > 0) {
      for (const w of preHealth.warnings) {
        log('WARN', modeDef.name, `Pre-run bottleneck: ${w}`);
      }
    }

    // Estimate remaining time
    if (i > 0 && Object.keys(modeTimes).length > 0) {
      const avgModeDuration = Object.values(modeTimes).reduce((a, b) => a + b, 0) / Object.keys(modeTimes).length;
      const remaining = avgModeDuration * (validModes.length - i);
      log('INFO', 'ESTIMATE', `Estimated time remaining: ${(remaining / 60000).toFixed(0)} minutes`);
    }

    // Run WFA
    const ok = await spawnWfa(modeDef.name, modeDef.env, modeDef.args, modeLogFile);
    const modeElapsed = Date.now() - modeStart;
    modeTimes[modeKey] = modeElapsed;

    log('INFO', modeDef.name, `Mode completed in ${(modeElapsed / 60000).toFixed(1)} minutes`, {
      success: ok,
      elapsedMs: modeElapsed,
    });

    // Archive results
    const archived = archiveResults(modeArchiveDir);
    log('INFO', modeDef.name, `Archived ${archived.length} files to ${modeArchiveDir}`);

    // Also copy the per-mode log
    try {
      fs.copyFileSync(modeLogFile, path.join(modeArchiveDir, `wfa-${modeDef.name.toLowerCase()}.log`));
    } catch { /* ignore */ }

    // Summarise
    modeResults[modeKey] = summariseMode(modeDef.label, modeArchiveDir);
    modeResults[modeKey].success = ok;
    modeResults[modeKey].elapsedMinutes = +(modeElapsed / 60000).toFixed(1);

    log('INFO', modeDef.name, 'Summary', {
      verdict: modeResults[modeKey].verdict,
      wfoe: modeResults[modeKey].wfoe,
      windowsPassed: modeResults[modeKey].windowsPassed,
      totalOosPnl: modeResults[modeKey].totalOosPnl,
    });

    // Post-run health check
    const postHealth = checkBottlenecks();
    if (postHealth.warnings.length > 0) {
      for (const w of postHealth.warnings) {
        log('WARN', modeDef.name, `Post-run bottleneck: ${w}`);
      }
    }

    // Force GC if available
    if (global.gc) {
      global.gc();
      log('INFO', modeDef.name, 'Forced garbage collection');
    }
  }

  // Restore original models (overnight run should NOT overwrite production params)
  banner('RESTORING ORIGINAL MODELS');
  try {
    const restored = restoreSnapshot(snap.ts);
    log('INFO', 'SNAPSHOT', `Restored: ${restored.restored.join(', ') || '(nothing)'}`, restored);
  } catch (err) {
    log('ERROR', 'SNAPSHOT', `Restore failed: ${err.message}`);
  }

  // Generate comparison
  banner('GENERATING COMPARISON REPORT');
  const comparison = generateComparison(modeResults);
  const comparisonPath = path.join(OVERNIGHT_DIR, 'comparison.json');
  fs.writeFileSync(comparisonPath, JSON.stringify(comparison, null, 2) + '\n');
  log('INFO', 'REPORT', `Comparison saved to ${comparisonPath}`);

  // Generate human summary
  const summaryText = generateHumanSummary(comparison);
  const summaryPath = path.join(OVERNIGHT_DIR, 'summary.txt');
  fs.writeFileSync(summaryPath, summaryText + '\n');
  log('INFO', 'REPORT', `Human summary saved to ${summaryPath}`);

  // Print summary
  console.log('\n' + summaryText);

  // Final timing
  const totalElapsed = Date.now() - startTime;
  banner(`WFA OVERNIGHT COMPLETE — Total: ${(totalElapsed / 60000).toFixed(1)} minutes`);
  log('INFO', 'MAIN', 'Overnight WFA completed', {
    totalMinutes: +(totalElapsed / 60000).toFixed(1),
    modesRun: validModes.length,
    modesSucceeded: Object.values(modeResults).filter(r => r.success).length,
  });

  // Log final file locations
  console.log('\n📁 Output files:');
  console.log(`  Log:         ${LOG_FILE}`);
  console.log(`  Comparison:  ${comparisonPath}`);
  console.log(`  Summary:     ${summaryPath}`);
  for (const modeKey of validModes) {
    const modeDef = MODE_DEFS[modeKey];
    console.log(`  ${modeDef.name}: data/overnight/${modeDef.name.toLowerCase()}/`);
  }

  logStream.end();
}

main().catch(err => {
  log('ERROR', 'MAIN', `Fatal error: ${err.message}`, { stack: err.stack });
  logStream.end();
  process.exit(1);
});
