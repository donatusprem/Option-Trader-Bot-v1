/** The live VWAP-cross path must act once per completed 5-minute bar, like the backtest does. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import cfgAll from '../config/strategies.json' with { type: 'json' };

/** 1-min bars from 09:15 IST: falls below VWAP for `n` minutes, then jumps above it. */
function bars(total, jumpAt) {
  return Array.from({ length: total }, (_, i) => {
    const base = i < jumpAt ? 25300 - Math.sin(i / 25) * 15 - i * 0.15 : 25345 + (i - jumpAt) * 2;
    const t = new Date(Date.UTC(2026, 11, 28, 3, 45 + i));
    return { date: t, open: base, high: base + 2, low: base - 2, close: base, volume: 1000 };
  });
}
function strategy() {
  const pick = { symbol: 'NFO:A', strike: 25300, price: 150, delta: 0.55, iv: '12', instrument_token: 9 };
  const chain = { currentLotSize: 65, currentExpiry: new Date('2099-01-01'), selectStrike: () => pick };
  const s = new DirectionalStrategy(chain, { data: { niftySpot: 25350, indiaVIX: 13 } },
    { ...cfgAll.directional, vwapCfg: { crossLookback: 1, emaSlope: false, minSD: 0, minRR: 0, maxSD: 99 } });
  s.setCapital(300000);
  return s;
}

test('ignores a cross on a 5-minute bar that is still forming', async () => {
  assert.equal(await strategy().evaluate(bars(303, 300)), null);
});

test('acts on the completed bar, once', async () => {
  const s = strategy();
  const candles = bars(305, 300);
  const first = await s.evaluate(candles);
  assert.equal(first?.direction, 'BUY_CALL');
  assert.equal(first.instrument_token, 9);
  assert.equal(await s.evaluate(candles), null);
  assert.equal(await s.evaluate(bars(306, 300)), null, 'same signal bar, one more minute of data');
});
