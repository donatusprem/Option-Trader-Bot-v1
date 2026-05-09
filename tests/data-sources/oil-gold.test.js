import { test } from 'node:test';
import assert from 'node:assert/strict';
import OilGoldTracker from '../../src/data-sources/oil-gold.js';

const mkPayload = (brent, gold, brentPrev, goldPrev) => ({
  quoteResponse: {
    result: [
      { symbol: 'BZ=F', regularMarketPrice: brent, regularMarketPreviousClose: brentPrev },
      { symbol: 'GC=F', regularMarketPrice: gold, regularMarketPreviousClose: goldPrev },
    ],
  },
});

test('OilGoldTracker: riskOff true when gold +>0.5% AND oil moves >1.5%', async () => {
  // Brent +2%, Gold +0.6%
  const t = new OilGoldTracker({ fetcher: async () => mkPayload(85.00, 2510, 83.33, 2495) });
  const snap = await t.fetchLatest();
  assert.equal(snap.riskOff, true);
  assert.ok(snap.brentChange > 1.5);
  assert.ok(snap.goldChange > 0.5);
});

test('OilGoldTracker: riskOff false when gold flat', async () => {
  const t = new OilGoldTracker({ fetcher: async () => mkPayload(85.00, 2495, 83.33, 2495) });
  const snap = await t.fetchLatest();
  assert.equal(snap.riskOff, false);
});

test('OilGoldTracker: riskOff false when gold up but oil flat', async () => {
  const t = new OilGoldTracker({ fetcher: async () => mkPayload(83.40, 2520, 83.33, 2495) });
  const snap = await t.fetchLatest();
  assert.equal(snap.riskOff, false, 'gold up but oil change <1.5% → no risk-off');
});

test('OilGoldTracker: handles missing symbols gracefully', async () => {
  const t = new OilGoldTracker({ fetcher: async () => ({ quoteResponse: { result: [] } }) });
  const snap = await t.fetchLatest();
  assert.equal(snap.brent, null);
  assert.equal(snap.riskOff, false);
});

test('OilGoldTracker: fetch failure returns cached snapshot', async () => {
  const t = new OilGoldTracker({
    fetcher: async () => {
      throw new Error('boom');
    },
  });
  const snap = await t.fetchLatest();
  assert.equal(snap.brent, null);
});
