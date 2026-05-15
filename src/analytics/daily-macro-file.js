/**
 * DailyMacroFile — Phase 7.0 WS2
 *
 * Lazy-loaded JSON-keyed-by-date lookup for backtest macro replay.
 * Generic shape: `{ "YYYY-MM-DD": <any record> }`.
 *
 * Used to plumb USD/INR, oil/gold, constituent breadth daily history into
 * `BacktestFeatureBundle.compute()`. Files are populated by external fetch
 * scripts (TBD) — this module just reads what's there and returns null
 * gracefully for missing dates or missing files.
 *
 * Why not load eagerly: WFA workers spawn many engines; we want each one
 * to mmap on demand and share immutable JSON without re-parsing. Single
 * load + cache per file path.
 *
 * Shape conventions (reader's choice — module is shape-agnostic):
 *   - usd_inr_daily.json:    { "YYYY-MM-DD": { close: 83.20, intradayTrend: "INR_STRONG" } }
 *   - oil_gold_daily.json:   { "YYYY-MM-DD": { oil: 78.5, gold: 2350 } }
 *   - breadth_daily.json:    { "YYYY-MM-DD": { breadthScore: 0.4, advancers: 32, decliners: 18 } }
 */

import { existsSync, readFileSync } from 'fs';

const _cache = new Map();

export class DailyMacroFile {
  /**
   * @param {string|null} path  — absolute path to a JSON daily file. Null/missing = inert.
   */
  constructor(path) {
    this.path = path || null;
    this._data = null; // lazy
    this._missing = false;
  }

  /** Force-load (or return cached). Returns the parsed object or null. */
  _ensureLoaded() {
    if (this._data || this._missing) return this._data;
    if (!this.path) { this._missing = true; return null; }

    if (_cache.has(this.path)) {
      const cached = _cache.get(this.path);
      this._data = cached;
      this._missing = cached === null;
      return cached;
    }

    if (!existsSync(this.path)) {
      _cache.set(this.path, null);
      this._missing = true;
      return null;
    }
    try {
      const raw = readFileSync(this.path, 'utf8');
      const parsed = JSON.parse(raw);
      _cache.set(this.path, parsed);
      this._data = parsed;
      return parsed;
    } catch (_) {
      _cache.set(this.path, null);
      this._missing = true;
      return null;
    }
  }

  /**
   * @param {string} date — YYYY-MM-DD
   * @returns {object|null}
   */
  lookup(date) {
    if (!date) return null;
    const data = this._ensureLoaded();
    if (!data) return null;
    this._lastDate = date;
    return data[date] ?? null;
  }

  /** Return the previous day's record (for trend computation). */
  _prevRecord(date) {
    if (!date || !this._lastDate) return null;
    const data = this._ensureLoaded();
    if (!data) return null;
    const keys = Object.keys(data).sort();
    const idx = keys.indexOf(date);
    return idx > 0 ? data[keys[idx - 1]] : null;
  }

  /** Test hook: clear the module-level cache so tests can re-load with fresh files. */
  static _resetCache() { _cache.clear(); }
}

export default DailyMacroFile;
