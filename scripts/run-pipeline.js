#!/usr/bin/env node
/**
 * NAD Sniper — End-to-end model retrain pipeline (Phase 8.0).
 *
 * Sequence:
 *   1. SNAPSHOT  — back up current optimized-params.json + q_table.json
 *   2. WFA       — node scripts/run-wfa.js (env + CLI flags built from args)
 *   3. GUARD     — verify data/optimized-params.json was written and WFOE ≥ 0.6
 *   4. PRETRAIN  — node scripts/pretrain-q.js (unless --skip-pretrain)
 *   5. FLAG-FLIP — patch config.system.useQLearning=true (only with --auto-flip)
 *
 * On any step failure → restore the snapshot. Q-table never gets out of sync
 * with optimized-params.
 *
 * Usage:
 *   node scripts/run-pipeline.js                     # baseline (fii-only, full grid)
 *   node scripts/run-pipeline.js --rich              # Phase 7 rich macro
 *   node scripts/run-pipeline.js --rich --smoke      # quick mechanics check
 *   node scripts/run-pipeline.js --rich --auto-flip  # full + flip useQLearning on
 *   node scripts/run-pipeline.js --skip-pretrain     # WFA only, leave q_table
 *
 * Flags: see scripts/lib/pipeline-cli.js
 */

import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { snapshot, restoreSnapshot } from './lib/model-snapshot.js';
import { parsePipelineArgs, buildPipelineEnv, buildWfaArgs, describePipeline } from './lib/pipeline-cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const flags = parsePipelineArgs(process.argv.slice(2));
const env = { ...process.env, ...buildPipelineEnv(flags) };
const wfaArgs = buildWfaArgs(flags);

function ts() { return new Date().toISOString().replace('T', ' ').slice(0, 19); }
function banner(label) {
  const bar = '═'.repeat(60);
  console.log(`\n${bar}\n${label}\n${bar}`);
}

function spawnNode(scriptRel, args = [], extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const cp = spawn('node', [path.join(ROOT, scriptRel), ...args], {
      stdio: 'inherit',
      env: { ...env, ...extraEnv },
      cwd: ROOT,
    });
    cp.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${scriptRel} exited ${code}`))));
    cp.on('error', reject);
  });
}

async function main() {
  banner(`NAD Sniper — Pipeline ${ts()} | ${describePipeline(flags)}`);

  // 1. SNAPSHOT
  banner('STEP 1/5 — Snapshot current models');
  const snap = snapshot({ label: flags.rich ? 'pre-rich' : 'pre-baseline' });
  console.log(`Snapshot dir: ${snap.dir}`);
  console.log(`Backed up: ${snap.present.join(', ') || '(none — fresh repo)'}`);
  if (snap.missing.length) console.log(`Missing (ok if first run): ${snap.missing.join(', ')}`);

  try {
    // 2. WFA
    banner('STEP 2/5 — Walk-Forward Analysis');
    console.log(`env: ${JSON.stringify(buildPipelineEnv(flags))}`);
    console.log(`argv: ${wfaArgs.join(' ') || '(none)'}`);
    await spawnNode('scripts/run-wfa.js', wfaArgs);

    // 3. GUARD
    banner('STEP 3/5 — Verify optimized-params.json');
    const optPath = path.join(ROOT, 'data', 'optimized-params.json');
    if (!fs.existsSync(optPath)) {
      throw new Error('data/optimized-params.json not produced — WFA gate (WFOE ≥ 0.6) failed. See data/wfa-report.json.');
    }
    const opt = JSON.parse(fs.readFileSync(optPath, 'utf8'));
    const wfoe = opt.performance?.wfoe;
    console.log(`optimized-params version=${opt.version}, WFOE=${wfoe?.toFixed?.(3)}, windows=${opt.performance?.windowCount}`);
    if (!Number.isFinite(wfoe) || wfoe < 0.6) {
      throw new Error(`WFOE ${wfoe} < 0.6 — refusing to pretrain on subpar params.`);
    }

    // 4. PRETRAIN
    if (flags.skipPretrain) {
      banner('STEP 4/5 — Pretrain Q-table (SKIPPED via --skip-pretrain)');
    } else {
      banner('STEP 4/5 — Pretrain Q-table');
      await spawnNode('scripts/pretrain-q.js');
      const qPath = path.join(ROOT, 'data_bank', 'q_table.json');
      if (!fs.existsSync(qPath)) throw new Error('data_bank/q_table.json not produced after pretrain.');
      const tableSize = Object.keys(JSON.parse(fs.readFileSync(qPath, 'utf8')) || {}).length;
      console.log(`q_table.json written, ${tableSize} state entries.`);
    }

    // 5. FLAG-FLIP
    if (flags.autoFlip && !flags.skipPretrain) {
      banner('STEP 5/5 — Flip config.system.useQLearning=true');
      const cfgPath = path.join(ROOT, 'config', 'default.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const before = cfg.system?.useQLearning;
      cfg.system = cfg.system || {};
      cfg.system.useQLearning = true;
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n');
      console.log(`config.system.useQLearning: ${before} → true`);
    } else {
      banner('STEP 5/5 — Q-Learning flag (manual)');
      console.log('To enable: edit config/default.json, set system.useQLearning = true');
      console.log('Or re-run with --auto-flip');
    }

    banner('PIPELINE COMPLETE');
    console.log(`Snapshot retained at: ${snap.dir}`);
    console.log('To roll back manually: copy files from the snapshot dir back into the repo.');
  } catch (err) {
    banner(`PIPELINE FAILED: ${err.message}`);
    console.error('Restoring snapshot...');
    try {
      const restored = restoreSnapshot(snap.ts);
      console.log(`Restored: ${restored.restored.join(', ') || '(nothing — snapshot was empty)'}`);
    } catch (rollbackErr) {
      console.error(`ROLLBACK FAILED: ${rollbackErr.message}`);
      console.error(`Manual restore: copy files from ${snap.dir} into the repo.`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Pipeline orchestrator error:', err);
  process.exit(1);
});
