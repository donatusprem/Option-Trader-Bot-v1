import { test } from 'node:test';
import assert from 'node:assert/strict';
import FiiCompositeScore from '../../src/data-sources/fii-composite.js';

const stub = (snap) => ({ getSnapshot: () => snap });

test('FiiComposite: all-bullish inputs → strongly positive score', () => {
  const f = new FiiCompositeScore({
    giftNifty: stub({ bias: 'STRONG_BULL' }),
    fiiTracker: { ratio: 0.9 }, // strong buying
    usdInr: stub({ intradayTrend: 'INR_STRONG' }),
    constituents: stub({ breadthScore: 0.8 }),
  });
  const snap = f.compute();
  assert.ok(snap.score > 0.5, `expected >0.5, got ${snap.score}`);
  assert.equal(snap.components.giftScore, 1);
  assert.equal(snap.components.fiiScore, 0.8);
  assert.equal(snap.components.usdScore, 0.5);
});

test('FiiComposite: all-bearish inputs → strongly negative score', () => {
  const f = new FiiCompositeScore({
    giftNifty: stub({ bias: 'STRONG_BEAR' }),
    fiiTracker: { ratio: 0.1 },
    usdInr: stub({ intradayTrend: 'INR_WEAK' }),
    constituents: stub({ breadthScore: -0.7 }),
  });
  const snap = f.compute();
  assert.ok(snap.score < -0.5, `expected <-0.5, got ${snap.score}`);
});

test('FiiComposite: missing components default to neutral', () => {
  const f = new FiiCompositeScore({});
  const snap = f.compute();
  assert.equal(snap.score, 0);
  assert.equal(snap.components.giftScore, 0);
  assert.equal(snap.components.fiiScore, 0);
  assert.equal(snap.components.breadthScore, 0);
});

test('FiiComposite: weighted blend math is exact', () => {
  // gift=1 (0.35), fii=0 (0.30 * 0 = 0), usd=0, breadth=1 (0.20)
  const f = new FiiCompositeScore({
    giftNifty: stub({ bias: 'STRONG_BULL' }),
    fiiTracker: { ratio: 0.5 },
    usdInr: stub({ intradayTrend: 'FLAT' }),
    constituents: stub({ breadthScore: 1 }),
  });
  const snap = f.compute();
  assert.equal(snap.score, 0.55, '0.35*1 + 0.30*0 + 0.15*0 + 0.20*1 = 0.55');
});

test('FiiComposite: supports getBias() shape on FII tracker', () => {
  const f = new FiiCompositeScore({
    fiiTracker: { getBias: () => ({ ratio: 1.0 }) },
  });
  const snap = f.compute();
  assert.equal(snap.components.fiiScore, 1);
});
