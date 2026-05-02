import test from 'node:test';
import assert from 'node:assert';
import { AVWAPEngine } from '../src/indicators/avwap.js';

test('single anchor: VWAP equals weighted typical price across bars', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const c2 = { date: '2026-04-30T09:16:00.000Z', high: 105, low: 95, close: 100, volume: 20 };

  eng.addAnchor('session', c1);
  eng.update(c2);

  const snap = eng.snapshot();
  // tp1 = 95, tp2 = 100; cumPV = 95*10 + 100*20 = 2950; cumVol = 30; vwap = 98.333...
  assert.ok(Math.abs(snap.session.vwap - (2950 / 30)) < 1e-9);
  assert.ok(snap.session.bands.upper1 > snap.session.vwap);
  assert.ok(snap.session.bands.lower1 < snap.session.vwap);
});

test('multi-anchor: each anchor independent', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const c2 = { date: '2026-04-30T09:16:00.000Z', high: 105, low: 95, close: 100, volume: 20 };
  const c3 = { date: '2026-04-30T09:17:00.000Z', high: 110, low: 100, close: 105, volume: 30 };

  eng.addAnchor('session', c1);
  eng.update(c2);
  eng.addAnchor('mid', c2); // anchor at c2 — should only see c2 onwards
  eng.update(c3);

  const snap = eng.snapshot();
  // session: avg of c1..c3 weighted by vol
  // mid: avg of c2..c3 weighted by vol
  assert.ok(snap.session.vwap < snap.mid.vwap, 'mid anchor reflects later bars only');
});

test('zero-volume bar is skipped (no NaN, no contribution)', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  const cZero = { date: '2026-04-30T09:16:00.000Z', high: 200, low: 200, close: 200, volume: 0 };

  eng.addAnchor('session', c1);
  eng.update(cZero);

  const snap = eng.snapshot();
  assert.strictEqual(snap.session.vwap, 95); // unchanged by zero-vol bar
});

test('removeAnchor drops snapshot key', () => {
  const eng = new AVWAPEngine();
  const c1 = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };

  eng.addAnchor('session', c1);
  assert.ok('session' in eng.snapshot());
  eng.removeAnchor('session');
  assert.ok(!('session' in eng.snapshot()));
});

test('list returns active anchor names', () => {
  const eng = new AVWAPEngine();
  const c = { date: '2026-04-30T09:15:00.000Z', high: 100, low: 90, close: 95, volume: 10 };
  eng.addAnchor('a', c);
  eng.addAnchor('b', c);
  assert.deepStrictEqual(eng.list().sort(), ['a', 'b']);
});
