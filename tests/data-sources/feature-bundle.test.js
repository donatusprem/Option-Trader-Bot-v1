import { test } from 'node:test';
import assert from 'node:assert/strict';
import MacroFeatureBundle from '../../src/data-sources/feature-bundle.js';

const stub = (snap) => ({ getSnapshot: () => snap });

test('MacroFeatureBundle: aggregates all 5 sources', () => {
  const b = new MacroFeatureBundle({
    giftNifty: stub({ last: 25100, bias: 'BULL' }),
    constituents: stub({ breadthScore: 0.4, advDecline: 5 }),
    usdInr: stub({ last: 83.4, intradayTrend: 'FLAT' }),
    oilGold: stub({ brent: 85, gold: 2500, riskOff: false }),
    fiiComposite: { compute: () => ({ score: 0.42, components: {} }) },
  });
  const bundle = b.getBundle();
  assert.equal(bundle.giftNifty.bias, 'BULL');
  assert.equal(bundle.constituents.breadthScore, 0.4);
  assert.equal(bundle.usdInr.last, 83.4);
  assert.equal(bundle.oilGold.brent, 85);
  assert.equal(bundle.fiiComposite.score, 0.42);
});

test('MacroFeatureBundle: missing deps return null without throwing', () => {
  const b = new MacroFeatureBundle({});
  const bundle = b.getBundle();
  assert.equal(bundle.giftNifty, null);
  assert.equal(bundle.constituents, null);
  assert.equal(bundle.usdInr, null);
  assert.equal(bundle.oilGold, null);
  assert.equal(bundle.fiiComposite, null);
});

test('MacroFeatureBundle: fiiComposite without compute() falls back to getSnapshot', () => {
  const b = new MacroFeatureBundle({
    fiiComposite: stub({ score: 0.1, components: {} }),
  });
  const bundle = b.getBundle();
  assert.equal(bundle.fiiComposite.score, 0.1);
});

test('MacroFeatureBundle: contract is stable shape (5 keys)', () => {
  const b = new MacroFeatureBundle({});
  const keys = Object.keys(b.getBundle()).sort();
  assert.deepEqual(keys, ['constituents', 'fiiComposite', 'giftNifty', 'oilGold', 'usdInr']);
});
