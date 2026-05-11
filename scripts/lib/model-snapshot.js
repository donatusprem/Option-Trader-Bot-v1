/**
 * Model Snapshot — Phase 8.0 helper.
 *
 * Backs up and restores the two files that the pipeline mutates:
 *   - data/optimized-params.json   (written by run-wfa.js when WFOE ≥ 0.6)
 *   - data_bank/q_table.json       (written by pretrain-q.js)
 *
 * Snapshots live at `data/snapshots/<timestamp>/`. A failed pipeline can roll
 * back via `restoreSnapshot(ts)` so we never end up with a half-trained Q-table
 * keyed against an old param set.
 *
 * Pure file ops + JSON copy. Caller decides when to snapshot/restore.
 */

import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const SNAPSHOT_ROOT = path.join(ROOT, 'data', 'snapshots');

export const TRACKED_FILES = [
  'data/optimized-params.json',
  'data_bank/q_table.json',
];

/** Returns ISO-ish timestamp safe for filesystem (no colons). */
export function tsStamp(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '-').replace(/Z$/, '');
}

/**
 * Copy each tracked file (if it exists) into `data/snapshots/<ts>/`.
 * Missing files are simply skipped — caller can check the returned `present` list.
 *
 * @param {object} [opts]
 * @param {string} [opts.label] — appended to the timestamp for human-readable folders
 * @returns {{ts:string, dir:string, present:string[], missing:string[]}}
 */
export function snapshot(opts = {}) {
  const ts = opts.label ? `${tsStamp()}-${opts.label}` : tsStamp();
  const dir = path.join(SNAPSHOT_ROOT, ts);
  fs.mkdirSync(dir, { recursive: true });

  const present = [];
  const missing = [];
  for (const rel of TRACKED_FILES) {
    const src = path.join(ROOT, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      present.push(rel);
    } else {
      missing.push(rel);
    }
  }
  return { ts, dir, present, missing };
}

/**
 * Restore a previously-taken snapshot, overwriting current files in place.
 *
 * @param {string} ts — timestamp from `snapshot().ts`
 * @returns {{restored:string[], missing:string[]}}
 */
export function restoreSnapshot(ts) {
  const dir = path.join(SNAPSHOT_ROOT, ts);
  if (!fs.existsSync(dir)) {
    throw new Error(`snapshot not found: ${dir}`);
  }
  const restored = [];
  const missing = [];
  for (const rel of TRACKED_FILES) {
    const src = path.join(dir, rel);
    if (fs.existsSync(src)) {
      const dst = path.join(ROOT, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
      restored.push(rel);
    } else {
      missing.push(rel);
    }
  }
  return { restored, missing };
}

/** List all snapshots, newest first. */
export function listSnapshots() {
  if (!fs.existsSync(SNAPSHOT_ROOT)) return [];
  return fs
    .readdirSync(SNAPSHOT_ROOT)
    .filter((d) => fs.statSync(path.join(SNAPSHOT_ROOT, d)).isDirectory())
    .sort()
    .reverse();
}

export const _SNAPSHOT_ROOT = SNAPSHOT_ROOT;
