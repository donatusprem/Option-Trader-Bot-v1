import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import GiftNiftyTracker from '../../src/data-sources/gift-nifty.js';

/** Build a fake Kite client that returns a tiny NSEIX CSV + LTP map. */
function makeKite({ instruments, ltp, throwCsv = false, throwLtp = false, history = null, throwHistory = false } = {}) {
  return {
    async getInstrumentsCsv(_exchange) {
      if (throwCsv) throw new Error('csv boom');
      const headers = 'instrument_token,exchange_token,tradingsymbol,name,expiry,strike,tick_size,lot_size,instrument_type,segment,exchange';
      const rows = instruments.map(
        (i) =>
          `${i.instrument_token},${i.exchange_token || 0},${i.tradingsymbol},${i.name || 'NIFTY'},${i.expiry},${i.strike || 0},0.05,25,FUT,NSEIX-FUT,NSEIX`
      );
      return [headers, ...rows].join('\n');
    },
    async getLTP(_tokens) {
      if (throwLtp) throw new Error('ltp boom');
      return ltp;
    },
    async getHistoricalData(_token, _interval, _from, _to) {
      if (throwHistory) throw new Error('history boom');
      return history;
    },
  };
}

function tmpPersistPath(label = 'gift') {
  const dir = mkdtempSync(path.join(tmpdir(), `${label}-`));
  return { dir, file: path.join(dir, 'gift-prevclose.json') };
}

test('GiftNiftyTracker: resolveToken picks nearest expiry GIFTNIFTY', async () => {
  const kite = makeKite({
    instruments: [
      { instrument_token: 100, tradingsymbol: 'GIFTNIFTYFAR', expiry: '2026-12-25' },
      { instrument_token: 200, tradingsymbol: 'GIFTNIFTYNEAR', expiry: '2026-05-15' },
      { instrument_token: 300, tradingsymbol: 'OTHER', expiry: '2026-05-15' },
    ],
    ltp: {},
  });
  const t = new GiftNiftyTracker(kite);
  const token = await t.resolveToken();
  assert.equal(token, 200, 'nearest-expiry GIFT contract should resolve');
});

test('GiftNiftyTracker: resolveToken returns null when no GIFTNIFTY exists', async () => {
  const kite = makeKite({ instruments: [{ instrument_token: 1, tradingsymbol: 'OTHER', expiry: '2026-05-15' }], ltp: {} });
  const t = new GiftNiftyTracker(kite);
  assert.equal(await t.resolveToken(), null);
});

test('GiftNiftyTracker: fetchLatest fills snapshot and computes basis + bias', async () => {
  const kite = makeKite({
    instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
    ltp: { 200: { last_price: 25100 } },
  });
  const t = new GiftNiftyTracker(kite);
  t.setPrevClose(25000);
  const snap = await t.fetchLatest(25000);
  assert.equal(snap.last, 25100);
  assert.equal(snap.basis, 100);
  assert.equal(snap.change, 100);
  assert.equal(snap.bias, 'STRONG_BULL', 'basis>30 + change>0 → STRONG_BULL');
});

test('GiftNiftyTracker: bias mapping covers all bands', async () => {
  const t = new GiftNiftyTracker({});
  assert.equal(t._computeBias(null, 0), 'NEUTRAL');
  assert.equal(t._computeBias(0, 0), 'NEUTRAL');
  assert.equal(t._computeBias(15, 0), 'BULL');
  assert.equal(t._computeBias(50, 5), 'STRONG_BULL');
  assert.equal(t._computeBias(-15, 0), 'BEAR');
  assert.equal(t._computeBias(-50, -5), 'STRONG_BEAR');
});

test('GiftNiftyTracker: fetch failure returns cached snapshot, no throw', async () => {
  const kite = makeKite({
    instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
    ltp: {},
    throwLtp: true,
  });
  const t = new GiftNiftyTracker(kite);
  const snap = await t.fetchLatest(25000);
  assert.equal(snap.last, null, 'should fall back to initial cache');
  assert.equal(snap.bias, 'NEUTRAL');
});

test('GiftNiftyTracker: csv failure leaves token unresolved gracefully', async () => {
  const kite = makeKite({ instruments: [], ltp: {}, throwCsv: true });
  const t = new GiftNiftyTracker(kite);
  const token = await t.resolveToken();
  assert.equal(token, null);
  const snap = await t.fetchLatest(25000);
  assert.equal(snap.last, null);
});

// ─── Phase 5: seedPrevClose tests ───────────────────────────────────────

test('seedPrevClose: pulls yesterday close from Kite historical and persists to disk', async () => {
  const { dir, file } = tmpPersistPath('hist');
  try {
    const today = new Date().toISOString().slice(0, 10);
    const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const dayBefore = new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10);
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: {},
      // Kite-shape: { candles: [[date, o, h, l, c, v], ...] }
      history: {
        candles: [
          [dayBefore, 25000, 25080, 24950, 25050, 0],
          [yest, 25050, 25100, 25000, 25083.5, 0],
          // today's candle should be ignored even if present
          [today, 25083.5, 25090, 25075, 25085, 0],
        ],
      },
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    const res = await t.seedPrevClose();
    assert.equal(res.source, 'history');
    assert.equal(res.value, 25083.5);
    assert.equal(t.getSnapshot().prevClose, 25083.5);
    assert.equal(t.getSnapshot().prevCloseSource, 'history');
    assert.equal(existsSync(file), true);
    const persisted = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(persisted.close, 25083.5);
    assert.equal(persisted.asOf, yest);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seedPrevClose: falls back to disk when history fetch throws', async () => {
  const { dir, file } = tmpPersistPath('disk');
  try {
    writeFileSync(file, JSON.stringify({ close: 24911.25, asOf: '2026-05-09' }));
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: {},
      throwHistory: true,
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    const res = await t.seedPrevClose();
    assert.equal(res.source, 'disk');
    assert.equal(res.value, 24911.25);
    assert.equal(t.getSnapshot().prevClose, 24911.25);
    assert.equal(t.getSnapshot().prevCloseSource, 'disk');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seedPrevClose: returns null source when history empty and no disk file', async () => {
  const { dir, file } = tmpPersistPath('empty');
  try {
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: {},
      history: { candles: [] },
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    const res = await t.seedPrevClose();
    assert.equal(res.source, null);
    assert.equal(res.value, null);
    assert.equal(t.getSnapshot().prevClose, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('seedPrevClose: bare-array history shape is supported', async () => {
  const { dir, file } = tmpPersistPath('bare');
  try {
    const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: {},
      // Some flavors return a bare array
      history: [[yest, 25050, 25100, 25000, 25077.7, 0]],
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    const res = await t.seedPrevClose();
    assert.equal(res.source, 'history');
    assert.equal(res.value, 25077.7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchLatest: uses seeded prevClose, no self-seed when seed succeeded', async () => {
  const { dir, file } = tmpPersistPath('use');
  try {
    const yest = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: { 200: { last_price: 25120 } },
      history: { candles: [[yest, 25050, 25100, 25000, 25080, 0]] },
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    await t.seedPrevClose();
    const snap = await t.fetchLatest(25085); // basis = 25120 - 25085 = 35 → strict > 30
    assert.equal(snap.prevClose, 25080, 'should keep seeded prevClose, not overwrite with last');
    assert.equal(snap.change, 40);
    assert.equal(snap.basis, 35);
    assert.equal(snap.bias, 'STRONG_BULL');
    assert.equal(t.getSnapshot().prevCloseSource, 'history');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchLatest: self-seed labels source when no prior seed', async () => {
  const kite = makeKite({
    instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
    ltp: { 200: { last_price: 25120 } },
  });
  const t = new GiftNiftyTracker(kite);
  const snap = await t.fetchLatest(25090);
  assert.equal(snap.prevClose, 25120, 'self-seed falls back to last when no seed');
  assert.equal(t.getSnapshot().prevCloseSource, 'self-seed');
});

test('seedPrevClose: corrupt disk file is treated as missing', async () => {
  const { dir, file } = tmpPersistPath('corrupt');
  try {
    writeFileSync(file, 'not-json');
    const kite = makeKite({
      instruments: [{ instrument_token: 200, tradingsymbol: 'GIFTNIFTY', expiry: '2026-05-15' }],
      ltp: {},
      throwHistory: true,
    });
    const t = new GiftNiftyTracker(kite, { persistPath: file });
    const res = await t.seedPrevClose();
    assert.equal(res.source, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
