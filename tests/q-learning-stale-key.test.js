/**
 * Phase 4.5 — Q-Learning stale-key guard (#HIGH-1).
 *
 * Saved Q-table is keyed by `_stateKey()` output. If the codebase changes
 * `_stateKey()` to add/remove features, the OLD on-disk table becomes
 * unusable: its keys have a different field count than current lookups
 * produce, so every lookup MISSES. Without a guard the agent silently runs
 * untrained while looking trained.
 *
 * Guard: on _load(), inspect first key's field count and discard the table
 * if it doesn't match `STATE_KEY_FIELDS`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, existsSync, rmSync } from 'fs';
import path from 'path';
import os from 'os';
import { QLearningAgent, STATE_KEY_FIELDS } from '../src/analytics/q-learning-agent.js';

// We can't easily redirect Q_TABLE_PATH (module constant), but we CAN exercise
// _load via process.env.WORKER_ID — that path is computed lazily from env.
const TMP_DIR = path.resolve('data_bank');
const tmpFile = (workerId) => path.join(TMP_DIR, `q_table_worker_${workerId}.json`);

function setupWorkerFile(workerId, fields, value = 0.5) {
  if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR, { recursive: true });
  const stateKey = Array.from({ length: fields }, (_, i) => String(i)).join('|');
  const table = { q: { [`${stateKey}:HOLD`]: value }, eps: 0.1 };
  writeFileSync(tmpFile(workerId), JSON.stringify(table));
}

function teardownWorkerFile(workerId) {
  // Best-effort cleanup. Some sandboxed test environments (e.g. read-only
  // mounts) can't unlink. File names are randomized per-test, so leftovers
  // don't contaminate subsequent runs.
  const f = tmpFile(workerId);
  try { if (existsSync(f)) rmSync(f); } catch (_) { /* ignore EPERM */ }
}

test('STATE_KEY_FIELDS matches current _stateKey output', () => {
  // Lock the constant to the actual key shape so a future feature addition
  // either updates the constant or fails this test.
  const agent = new QLearningAgent();
  const trade = { entryPrice: 100, highWaterMark: 105 };
  const snap = {
    worst: 100, best: 105, ageMinutes: 10, currentVix: 15,
    vwapDistPct: 0.5, smcDistPct: 0.5, barsSincePeak: 5,
    entryPrice: 100, highWaterMark: 105,
  };
  const key = agent._stateKey(trade, snap);
  const fields = key.split('|').length;
  assert.equal(fields, STATE_KEY_FIELDS,
    `_stateKey produced ${fields} fields but STATE_KEY_FIELDS=${STATE_KEY_FIELDS}. ` +
    `Update either _stateKey or the constant.`);
});

test('stale Q-table (wrong field count) is discarded on load', () => {
  const wid = 'test_stale_' + Math.random().toString(36).slice(2, 8);
  process.env.WORKER_ID = wid;
  // Write a 10-field table (the actual on-disk shape we found in prod).
  setupWorkerFile(wid, 10, 0.42);

  // Suppress console.warn during the load
  const origWarn = console.warn;
  let warned = false;
  console.warn = (msg) => { if (String(msg).includes('Discarding stale')) warned = true; };

  try {
    const agent = new QLearningAgent();
    assert.equal(Object.keys(agent.q).length, 0, 'stale table must be discarded');
    assert.ok(warned, 'must warn about discard');
  } finally {
    console.warn = origWarn;
    delete process.env.WORKER_ID;
    teardownWorkerFile(wid);
  }
});

test('current-shape Q-table loads normally', () => {
  const wid = 'test_current_' + Math.random().toString(36).slice(2, 8);
  process.env.WORKER_ID = wid;
  setupWorkerFile(wid, STATE_KEY_FIELDS, 0.77);

  try {
    const agent = new QLearningAgent();
    assert.ok(Object.keys(agent.q).length >= 1, 'current-shape table must load');
    assert.equal(agent.eps, 0.1, 'eps must be restored from disk');
  } finally {
    delete process.env.WORKER_ID;
    teardownWorkerFile(wid);
  }
});

test('empty/missing Q-table → fresh agent, no crash', () => {
  const wid = 'test_missing_' + Math.random().toString(36).slice(2, 8);
  process.env.WORKER_ID = wid;
  // No file written.
  try {
    const agent = new QLearningAgent();
    // Falls back to main file or {} — either way, no crash, sane state
    assert.ok(typeof agent.q === 'object');
    assert.ok(typeof agent.eps === 'number');
  } finally {
    delete process.env.WORKER_ID;
  }
});
