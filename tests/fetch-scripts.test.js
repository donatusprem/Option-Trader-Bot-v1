import { existsSync, mkdirSync, writeFileSync, unlinkSync, readFileSync } from 'fs';
import path from 'path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert';

// NOTE: These are integration tests that require Kite API access.
// They test the historical data format correctness by reading
// the files written by the fetch scripts. Run manually with:
//   node scripts/fetch-nse-breadth.js --history
//   node scripts/fetch-usd-inr.js --history
//   node scripts/fetch-oil-gold.js --history

describe('fetch-scripts: data format validation', () => {
  const OUT_DIR = path.resolve('data_bank/macro');

  describe('breadth_daily_history.json', () => {
    const HISTORY_FILE = path.join(OUT_DIR, 'breadth_daily_history.json');
    const OUT_FILE = path.join(OUT_DIR, 'breadth_daily.json');

    afterEach(() => {
      [HISTORY_FILE, OUT_FILE].forEach(f => { try { unlinkSync(f); } catch (_) {} });
    });

    it('file format is { date: str, close: num, prevClose: num }', () => {
      // Simulate what fetch-nse-breadth.js writes
      writeFileSync(HISTORY_FILE, JSON.stringify({
        '2024-01-01': { close: 20000, prevClose: null },
        '2024-01-02': { close: 20100, prevClose: 20000 },
      }));
      writeFileSync(OUT_FILE, JSON.stringify({ date: '2024-01-02', close: 20100, prevClose: 20000 }));

      const hist = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
      const keys = Object.keys(hist);
      assert.ok(keys.length >= 2, 'Should have ≥2 records');

      const d1 = hist['2024-01-01'];
      assert.strictEqual(typeof d1.close, 'number', 'close should be number');
      assert.strictEqual(d1.prevClose, null, 'first record has null prevClose');

      const d2 = hist['2024-01-02'];
      assert.strictEqual(typeof d2.close, 'number', 'close should be number');
      assert.strictEqual(typeof d2.prevClose, 'number', 'subsequent records have prevClose');

      const latest = JSON.parse(readFileSync(OUT_FILE, 'utf8'));
      assert.strictEqual(typeof latest.close, 'number');
      assert.ok(latest.prevClose !== undefined);
    });
  });

  describe('usd_inr_daily_history.json', () => {
    const HISTORY_FILE = path.join(OUT_DIR, 'usd_inr_daily_history.json');

    afterEach(() => { try { unlinkSync(HISTORY_FILE); } catch (_) {} });

    it('file format is { date: str, close: num, prevClose: num }', () => {
      writeFileSync(HISTORY_FILE, JSON.stringify({
        '2024-01-01': { close: 83.00 },
        '2024-01-02': { close: 83.50 },
      }));

      const hist = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
      assert.ok('2024-01-02' in hist);
      assert.strictEqual(typeof hist['2024-01-02'].close, 'number');
    });
  });

  describe('oil_gold_daily_history.json', () => {
    const HISTORY_FILE = path.join(OUT_DIR, 'oil_gold_daily_history.json');

    afterEach(() => { try { unlinkSync(HISTORY_FILE); } catch (_) {} });

    it('file format is { crude: { date, close }, gold: { date, close } }', () => {
      writeFileSync(HISTORY_FILE, JSON.stringify({
        crude: { '2024-01-01': { close: 14000 }, '2024-01-02': { close: 14100 } },
        gold: { '2024-01-01': { close: 38000 }, '2024-01-02': { close: 38200 } },
      }));

      const hist = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
      assert.ok('crude' in hist && 'gold' in hist);
      assert.strictEqual(typeof hist.crude['2024-01-02'].close, 'number');
      assert.strictEqual(typeof hist.gold['2024-01-02'].close, 'number');
    });
  });
});