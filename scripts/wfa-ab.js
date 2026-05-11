#!/usr/bin/env node
/**
 * WFA A/B harness — Phase 8.0.
 *
 * Runs WFA twice (baseline fii-only vs Phase-7 rich macro) and produces a
 * side-by-side diff so you can see whether the macro composite gate is
 * actually doing useful work in WFA.
 *
 * Sequence:
 *   A. SNAPSHOT current models so neither run mutates them permanently
 *   B. Run #1 — baseline (WFA_MACRO_RICH unset)         → archive output as data/ab/baseline/
 *   C. Run #2 — rich     (WFA_MACRO_RICH=1)             → archive output as data/ab/rich/
 *   D. Diff   — print side-by-side WFOE / PF / PnL / gates
 *   E. RESTORE original models (so live capital isn't accidentally relying
 *      on params that came out of an A/B experiment)
 *
 * Usage:
 *   node scripts/wfa-ab.js                  # full A/B (multi-hour)
 *   node scripts/wfa-ab.js --smoke          # quick mechanics check (~few min)
 *   node scripts/wfa-ab.js --confluence     # both runs use confluence mode
 *
 * Notes:
 *   - The harness preserves your existing optimized-params.json by snapshotting
 *     and restoring it. The two A/B runs each overwrite the in-flight files;
 *     archived copies stay in data/ab/{baseline,rich}/ for inspection.
 *   - Gate (WFOE ≥ 0.6) failures are logged but do not abort the harness —
 *     the A/B comparison is informative even when one or both arms fail.
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { snapshot, restoreSnapshot } from './lib/model-snapshot.js';
import { parsePipelineArgs, buildPipelineEnv, buildWfaArgs } from './lib/pipeline-cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ARCHIVE_FILES = [
  'data/optimized-params.json',
  'data/wfa-report.json',
  'data/wfa-distribution.json',
  'data/wfa-analysis.json',
];

function banner(s) { console.log('\n' + '═'.repeat(60) + '\n' + s + '\n' + '═'.repeat(60)); }

function archive(toDir) {
  fs.mkdirSync(toDir, { recursive: true });
  const archived = [];
  for (const rel of ARCHIVE_FILES) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(toDir, path.basename(rel));
    fs.copyFileSync(src, dst);
    archived.push(rel);
  }
  return archived;
}

function spawnWfa(extraEnv, argv) {
  return new Promise((resolve, reject) => {
    const cp = spawn('node', [path.join(ROOT, 'scripts/run-wfa.js'), ...argv], {
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv },
      cwd: ROOT,
    });
    cp.on('close', (code) => resolve(code === 0));
    cp.on('error', reject);
  });
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function summarise(label, dir) {
  const opt = readJson(path.join(dir, 'optimized-params.json'));
  const report = readJson(path.join(dir, 'wfa-report.json'));
  const analysis = readJson(path.join(dir, 'wfa-analysis.json'));
  const dist = readJson(path.join(dir, 'wfa-distribution.json'));

  const verdict = report?.summary?.verdict || (opt ? 'PASS' : 'FAIL');
  const wfoe = report?.summary?.medianWfoe ?? opt?.performance?.wfoe ?? null;
  const wins = report?.windows ?? [];
  const meanPf = wins.length ? +(wins.reduce((s, w) => s + (w.oos?.pf || 0), 0) / wins.length).toFixed(2) : null;
  const meanPnl = wins.length ? +(wins.reduce((s, w) => s + (w.oos?.pnl || 0), 0) / wins.length).toFixed(0) : null;
  const totalCombos = analysis?.performance?.totalEvaluations ?? null;
  const topRejection = analysis?.rejections
    ? Object.entries(analysis.rejections).sort((a, b) => b[1] - a[1])[0]
    : null;
  const topGate = analysis?.gateFailures
    ? Object.entries(analysis.gateFailures).sort((a, b) => b[1] - a[1])[0]
    : null;

  return { label, verdict, wfoe, wins: wins.length, meanPf, meanPnl, totalCombos, topRejection, topGate, distRows: dist?.distribution?.length };
}

function row(name, val) { return `  ${name.padEnd(20)} ${String(val ?? '—')}`; }

function diff(a, b) {
  banner('A/B DIFF — baseline vs rich');
  console.log(row('label', `${a.label}  vs  ${b.label}`));
  console.log(row('verdict', `${a.verdict}  vs  ${b.verdict}`));
  console.log(row('median WFOE', `${a.wfoe}  vs  ${b.wfoe}`));
  console.log(row('windows passed', `${a.wins}  vs  ${b.wins}`));
  console.log(row('mean OOS PF', `${a.meanPf}  vs  ${b.meanPf}`));
  console.log(row('mean OOS PnL', `${a.meanPnl}  vs  ${b.meanPnl}`));
  console.log(row('total evals', `${a.totalCombos}  vs  ${b.totalCombos}`));
  console.log(row('top rejection', `${a.topRejection?.[0]}=${a.topRejection?.[1]}  vs  ${b.topRejection?.[0]}=${b.topRejection?.[1]}`));
  console.log(row('top gate fail', `${a.topGate?.[0]}=${a.topGate?.[1]}  vs  ${b.topGate?.[0]}=${b.topGate?.[1]}`));
  console.log(row('distribution rows', `${a.distRows}  vs  ${b.distRows}`));
  if (Number.isFinite(a.wfoe) && Number.isFinite(b.wfoe)) {
    const delta = +(b.wfoe - a.wfoe).toFixed(3);
    console.log(`\n  Δ WFOE = ${delta >= 0 ? '+' : ''}${delta}  ${delta >= 0 ? '(rich helped)' : '(baseline better)'}`);
  }
}

async function main() {
  const cli = parsePipelineArgs(process.argv.slice(2));
  banner(`WFA A/B — ${new Date().toISOString().slice(0, 19)} | smoke=${cli.smoke}`);

  const snap = snapshot({ label: 'wfa-ab' });
  console.log(`Snapshot: ${snap.dir}`);

  const baselineDir = path.join(ROOT, 'data', 'ab', 'baseline');
  const richDir = path.join(ROOT, 'data', 'ab', 'rich');

  try {
    // RUN 1 — baseline
    banner('RUN 1/2 — baseline (fii-only)');
    const okA = await spawnWfa(buildPipelineEnv({ ...cli, rich: false }), buildWfaArgs(cli));
    if (!okA) console.warn('Baseline WFA exited non-zero — proceeding to archive whatever we have.');
    fs.mkdirSync(baselineDir, { recursive: true });
    archive(baselineDir);

    // RUN 2 — rich
    banner('RUN 2/2 — rich macro');
    const okB = await spawnWfa(buildPipelineEnv({ ...cli, rich: true }), buildWfaArgs(cli));
    if (!okB) console.warn('Rich WFA exited non-zero — proceeding to archive whatever we have.');
    fs.mkdirSync(richDir, { recursive: true });
    archive(richDir);

    // DIFF
    diff(summarise('baseline', baselineDir), summarise('rich', richDir));
  } finally {
    banner('Restoring original models');
    const r = restoreSnapshot(snap.ts);
    console.log(`Restored: ${r.restored.join(', ') || '(nothing — snapshot empty)'}`);
    console.log(`Archives kept at: ${baselineDir}, ${richDir}`);
  }
}

main().catch((err) => {
  console.error('A/B harness error:', err);
  process.exit(1);
});
