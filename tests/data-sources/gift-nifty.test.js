import { test } from 'node:test';
import assert from 'node:assert/strict';
import GiftNiftyTracker from '../../src/data-sources/gift-nifty.js';

/** Build a fake Kite client that returns a tiny NSEIX CSV + LTP map. */
function makeKite({ instruments, ltp, throwCsv = false, throwLtp = false } = {}) {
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
  };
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
