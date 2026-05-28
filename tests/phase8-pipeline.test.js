/**
 * Phase 8.0 — pipeline orchestrator helpers.
 *
 * The orchestrator itself spawns child processes (WFA = multi-hour) — too
 * heavy to test inline. We test the deterministic helpers instead:
 *   - parsePipelineArgs / buildPipelineEnv / buildWfaArgs
 *   - model-snapshot snapshot / restoreSnapshot / listSnapshots
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import {
  parsePipelineArgs,
  buildPipelineEnv,
  buildWfaArgs,
  describePipeline,
  _FLAG_DEFAULTS,
} from '../scripts/lib/pipeline-cli.js';

// ─── parsePipelineArgs ──────────────────────────────────────────────────

test('parsePipelineArgs: empty argv → all defaults', () => {
  const flags = parsePipelineArgs([]);
  assert.deepEqual(flags, _FLAG_DEFAULTS);
});

test('parsePipelineArgs: recognises all bool flags', () => {
  const flags = parsePipelineArgs([
    '--rich', '--no-macro', '--smoke', '--auto-flip',
    '--skip-pretrain', '--confluence', '--bypass-regime', '--use-q',
  ]);
  assert.equal(flags.rich, true);
  assert.equal(flags.noMacro, true);
  assert.equal(flags.smoke, true);
  assert.equal(flags.autoFlip, true);
  assert.equal(flags.skipPretrain, true);
  assert.equal(flags.confluence, true);
  assert.equal(flags.bypassRegime, true);
  assert.equal(flags.useQ, true);
});

test('parsePipelineArgs: extracts daily-file paths', () => {
  const flags = parsePipelineArgs([
    '--usd=data/usd.json',
    '--breadth=data/breadth.json',
    '--oilgold=data/og.json',
  ]);
  assert.equal(flags.usdPath, 'data/usd.json');
  assert.equal(flags.breadthPath, 'data/breadth.json');
  assert.equal(flags.oilGoldPath, 'data/og.json');
});

test('parsePipelineArgs: ignores unknown flags (forward-compat)', () => {
  const flags = parsePipelineArgs(['--rich', '--something-new=x']);
  assert.equal(flags.rich, true);
  assert.equal(flags.usdPath, null);
});

// ─── buildPipelineEnv ───────────────────────────────────────────────────

test('buildPipelineEnv: rich → WFA_MACRO_RICH=1 only', () => {
  const env = buildPipelineEnv({ ..._FLAG_DEFAULTS, rich: true });
  assert.equal(env.WFA_MACRO_RICH, '1');
  assert.equal(env.WFA_MACRO, undefined);
});

test('buildPipelineEnv: noMacro → WFA_MACRO=0 (disables both)', () => {
  const env = buildPipelineEnv({ ..._FLAG_DEFAULTS, noMacro: true });
  assert.equal(env.WFA_MACRO, '0');
});

test('buildPipelineEnv: smoke sets WFA_LIMIT_COMBOS + WFA_LIMIT_WINDOWS', () => {
  const env = buildPipelineEnv({ ..._FLAG_DEFAULTS, smoke: true });
  assert.equal(env.WFA_LIMIT_COMBOS, '8');
  assert.equal(env.WFA_LIMIT_WINDOWS, '2');
});

test('buildPipelineEnv: file paths surface as env vars', () => {
  const env = buildPipelineEnv({ ..._FLAG_DEFAULTS, rich: true, usdPath: 'a', breadthPath: 'b', oilGoldPath: 'c' });
  assert.equal(env.WFA_MACRO_USD_PATH, 'a');
  assert.equal(env.WFA_MACRO_BREADTH_PATH, 'b');
  assert.equal(env.WFA_MACRO_OILGOLD_PATH, 'c');
});

test('buildPipelineEnv: useQ → WFA_USE_Q_LEARNING=1', () => {
  const env = buildPipelineEnv({ ..._FLAG_DEFAULTS, useQ: true });
  assert.equal(env.WFA_USE_Q_LEARNING, '1');
});

test('buildPipelineEnv: defaults produce empty env (caller merges with process.env)', () => {
  const env = buildPipelineEnv(_FLAG_DEFAULTS);
  assert.deepEqual(env, {});
});

// ─── buildWfaArgs ───────────────────────────────────────────────────────

test('buildWfaArgs: confluence + bypass-regime forwarded as CLI args', () => {
  const args = buildWfaArgs({ ..._FLAG_DEFAULTS, confluence: true, bypassRegime: true });
  assert.deepEqual(args, ['--mode=confluence', '--bypass-regime']);
});

test('buildWfaArgs: useQ forwarded as CLI arg', () => {
  const args = buildWfaArgs({ ..._FLAG_DEFAULTS, useQ: true });
  assert.deepEqual(args, ['--use-q']);
});

test('buildWfaArgs: no flags → empty args', () => {
  assert.deepEqual(buildWfaArgs(_FLAG_DEFAULTS), []);
});

// ─── describePipeline ───────────────────────────────────────────────────

test('describePipeline: human-readable summary', () => {
  const s = describePipeline({ ..._FLAG_DEFAULTS, rich: true, smoke: true, autoFlip: true, useQ: true });
  assert.match(s, /SMOKE/);
  assert.match(s, /RICH/);
  assert.match(s, /auto-flip-q/);
  assert.match(s, /use-q/);
});

// ─── model-snapshot ─────────────────────────────────────────────────────

test('model-snapshot: snapshot copies tracked files only when present', async () => {
  // We use isolated temp dirs by monkey-patching path resolution: the helper
  // reads from process.cwd() relative paths, so we just operate inside a
  // temp ROOT and dynamically import a fresh copy under that cwd.
  const tmp = mkdtempSync(path.join(tmpdir(), 'snap-'));
  const origCwd = process.cwd();
  try {
    // Build a fake repo layout
    fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'data_bank'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'scripts/lib'), { recursive: true });
    writeFileSync(path.join(tmp, 'data', 'optimized-params.json'), '{"version":99}');
    // Note: q_table.json deliberately absent — should land in `missing`.

    // Copy our helper into the fake repo so the relative path math works.
    fs.copyFileSync(
      path.join(origCwd, 'scripts/lib/model-snapshot.js'),
      path.join(tmp, 'scripts/lib/model-snapshot.js')
    );

    process.chdir(tmp);
    const helper = await import(`${path.join(tmp, 'scripts/lib/model-snapshot.js')}?t=${Date.now()}`);
    const r = helper.snapshot({ label: 'unit' });
    assert.ok(r.dir.includes(tmp), 'snapshot dir under fake root');
    assert.ok(r.present.includes('data/optimized-params.json'));
    assert.ok(r.missing.includes('data_bank/q_table.json'));
    // File copied
    const copied = fs.readFileSync(path.join(r.dir, 'data/optimized-params.json'), 'utf8');
    assert.equal(JSON.parse(copied).version, 99);

    // Restore — overwrite source then verify we got it back
    writeFileSync(path.join(tmp, 'data', 'optimized-params.json'), '{"version":42}');
    const restored = helper.restoreSnapshot(r.ts);
    assert.ok(restored.restored.includes('data/optimized-params.json'));
    const after = fs.readFileSync(path.join(tmp, 'data/optimized-params.json'), 'utf8');
    assert.equal(JSON.parse(after).version, 99, 'restored to snapshot version');

    // listSnapshots returns the dir we just created
    const snaps = helper.listSnapshots();
    assert.ok(snaps.includes(r.ts));
  } finally {
    process.chdir(origCwd);
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('model-snapshot: restoreSnapshot throws on missing timestamp', async () => {
  const helper = await import('../scripts/lib/model-snapshot.js');
  assert.throws(() => helper.restoreSnapshot('does-not-exist-zzz'), /snapshot not found/);
});
