import { test } from 'node:test';
import assert from 'node:assert/strict';
import UsdInrTracker from '../../src/data-sources/usd-inr.js';

const mkPayload = (price, prevClose) => ({
  quoteResponse: { result: [{ regularMarketPrice: price, regularMarketPreviousClose: prevClose }] },
});

test('UsdInrTracker: INR_WEAK when USD up >0.05', async () => {
  const t = new UsdInrTracker({ fetcher: async () => mkPayload(83.50, 83.40) });
  const snap = await t.fetchLatest();
  assert.equal(snap.intradayTrend, 'INR_WEAK');
  assert.equal(snap.last, 83.50);
  assert.equal(snap.change, 0.1);
});

test('UsdInrTracker: INR_STRONG when USD down <-0.05', async () => {
  const t = new UsdInrTracker({ fetcher: async () => mkPayload(83.30, 83.45) });
  const snap = await t.fetchLatest();
  assert.equal(snap.intradayTrend, 'INR_STRONG');
});

test('UsdInrTracker: FLAT inside threshold', async () => {
  const t = new UsdInrTracker({ fetcher: async () => mkPayload(83.42, 83.40) });
  const snap = await t.fetchLatest();
  assert.equal(snap.intradayTrend, 'FLAT');
});

test('UsdInrTracker: fetch failure preserves cache, no throw', async () => {
  const t = new UsdInrTracker({
    fetcher: async () => {
      throw new Error('network down');
    },
  });
  const snap = await t.fetchLatest();
  assert.equal(snap.last, null);
  assert.equal(snap.intradayTrend, 'FLAT');
});

test('UsdInrTracker: empty quoteResponse returns initial cache', async () => {
  const t = new UsdInrTracker({ fetcher: async () => ({ quoteResponse: { result: [] } }) });
  const snap = await t.fetchLatest();
  assert.equal(snap.last, null);
});
