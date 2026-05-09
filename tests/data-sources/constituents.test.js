import { test } from 'node:test';
import assert from 'node:assert/strict';
import ConstituentBreadth from '../../src/data-sources/constituents.js';
import constituentsCfg from '../../config/nifty-constituents.json' with { type: 'json' };

const HDFC = constituentsCfg.stocks.find((s) => s.symbol === 'HDFCBANK');
const RIL = constituentsCfg.stocks.find((s) => s.symbol === 'RELIANCE');

/** Push synthetic ticks to build a non-trivial VP and a final LTP above VAH. */
function pushBullishTicks(c, token, basePrice) {
  // Build VP cluster around basePrice, then push LTP higher
  for (let i = 0; i < 20; i++) {
    c.onTick({ instrument_token: token, last_price: basePrice + (i % 3) * 0.05, volume_traded: (i + 1) * 1000 });
  }
  // Final tick well above the cluster
  c.onTick({ instrument_token: token, last_price: basePrice + 5, volume_traded: 25000 });
}

function pushBearishTicks(c, token, basePrice) {
  for (let i = 0; i < 20; i++) {
    c.onTick({ instrument_token: token, last_price: basePrice + (i % 3) * 0.05, volume_traded: (i + 1) * 1000 });
  }
  c.onTick({ instrument_token: token, last_price: basePrice - 5, volume_traded: 25000 });
}

test('ConstituentBreadth: bullish ticks on HDFC + RIL → positive breadthScore', () => {
  const c = new ConstituentBreadth({}, { data: {} });
  pushBullishTicks(c, HDFC.token, 1500);
  pushBullishTicks(c, RIL.token, 2400);
  const snap = c.computeBreadth();
  assert.ok(snap.breadthScore > 0, `expected positive breadth, got ${snap.breadthScore}`);
  assert.ok(snap.netBuy >= HDFC.weight + RIL.weight - 0.001, 'netBuy should sum HDFC+RIL weights');
  assert.equal(snap.advDecline, 2);
});

test('ConstituentBreadth: bearish ticks → negative breadthScore', () => {
  const c = new ConstituentBreadth({}, { data: {} });
  pushBearishTicks(c, HDFC.token, 1500);
  const snap = c.computeBreadth();
  assert.ok(snap.breadthScore < 0, `expected negative breadth, got ${snap.breadthScore}`);
  assert.ok(snap.netSell >= HDFC.weight - 0.001);
  assert.equal(snap.advDecline, -1);
});

test('ConstituentBreadth: empty state yields zero snapshot', () => {
  const c = new ConstituentBreadth({}, { data: {} });
  const snap = c.computeBreadth();
  assert.equal(snap.breadthScore, 0);
  assert.equal(snap.advDecline, 0);
  assert.equal(snap.netBuy, 0);
  assert.equal(snap.netSell, 0);
});

test('ConstituentBreadth: ticks for unknown tokens are ignored', () => {
  const c = new ConstituentBreadth({}, { data: {} });
  c.onTick({ instrument_token: 999999999, last_price: 100, volume_traded: 50000 });
  const snap = c.computeBreadth();
  assert.equal(snap.breadthScore, 0);
});

test('ConstituentBreadth: subscribe pushes only non-null tokens', () => {
  const c = new ConstituentBreadth({}, { data: {} });
  let subbed = null;
  c.subscribe({ subscribe: (toks) => (subbed = toks) });
  assert.ok(Array.isArray(subbed));
  assert.ok(subbed.length >= 1, 'should subscribe at least one token');
  assert.ok(subbed.every((t) => Number.isFinite(t)), 'all tokens must be numeric');
});
