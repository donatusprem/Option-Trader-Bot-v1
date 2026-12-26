import test from 'node:test';
import assert from 'node:assert/strict';
import { TickerManager } from '../src/core/kite-ticker.js';
import TradingSystem from '../src/index.js';

test('listeners survive a re-login (a new socket used to leave the bot deaf)', () => {
  const t = new TickerManager('k', 'old');
  let got = 0;
  t.on('ticks', () => got++);
  const before = t.ticker;
  t.setAccessToken('new');
  assert.notEqual(t.ticker, before);
  t._emit('ticks', []);
  assert.equal(got, 1);
});

test('no new trades on stale prices', () => {
  const s = new TradingSystem();
  s.marketData = { data: { lastUpdate: Date.now() - 5 * 60000 } };
  assert.equal(s._pricesAreFresh(), false);
  s.marketData.data.lastUpdate = Date.now();
  assert.equal(s._pricesAreFresh(), true);
});
