/**
 * Phase 2 — Probability engine consumes macro composite score.
 *
 * Before Phase 2, fiiCompositeScore was computed but discarded; the
 * probability engine's fiiBias table key was driven by a hardcoded 'Neutral'.
 * These tests pin the new behaviour: composite score → band → table key.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import ProbabilityEngine from '../src/analytics/probability-engine.js';
import ProbaFeatures from '../src/analytics/proba-features.js';

function baseMarketState(extra = {}) {
  return {
    spot: 25000,
    pcr: 1.0,
    oiChange: 0,
    priceChange: 0,
    vix: 15,
    vixChange: 0,
    fiiData: { ratio: 0.5, net: 0, bias: 'Neutral' },
    regime: 'TRENDING_UP',
    dayOfWeek: 2,
    timeToExpiry: 3,
    totalCallOI: 100000,
    totalPutOI: 100000,
    atmIV: 18,
    maxPain: 25000,
    spotChange1d: 0,
    spotChange3d: 0,
    spotChange5d: 0,
    ...extra,
  };
}

test('compositeBand: score thresholds map to expected labels', () => {
  const f = new ProbaFeatures();
  assert.equal(f._compositeBand(0.6), 'Strongly Bullish');
  assert.equal(f._compositeBand(0.3), 'Bullish');
  assert.equal(f._compositeBand(0.0), 'Neutral');
  assert.equal(f._compositeBand(-0.3), 'Bearish');
  assert.equal(f._compositeBand(-0.6), 'Strongly Bearish');
});

test('buildFeatures: fiiCompositeScore propagates into features', () => {
  const f = new ProbaFeatures();
  const features = f.buildFeatures(baseMarketState({ fiiCompositeScore: 0.7 }));
  assert.equal(features.fiiCompositeScore, 0.7);
  assert.equal(features.fiiCompositeBias, 'Strongly Bullish');
});

test('probability engine: bullish composite skews up-prob higher', () => {
  const engine = new ProbabilityEngine();
  const bullState = baseMarketState({ fiiCompositeScore: 0.7 });
  const neutralState = baseMarketState({ fiiCompositeScore: 0.0 });

  const bull = engine.computeProbability(bullState);
  // reset history so neutral run isn't influenced
  engine.features = new ProbaFeatures();
  const neutral = engine.computeProbability(neutralState);

  assert.ok(
    bull.probabilities.up > neutral.probabilities.up,
    `bull up=${bull.probabilities.up.toFixed(3)} neutral up=${neutral.probabilities.up.toFixed(3)}`
  );
  assert.equal(bull.features.fiiCompositeBias, 'Strongly Bullish');
});

test('probability engine: bearish composite skews down-prob higher', () => {
  const engine = new ProbabilityEngine();
  const bear = engine.computeProbability(baseMarketState({ fiiCompositeScore: -0.7 }));
  assert.equal(bear.features.fiiCompositeBias, 'Strongly Bearish');
  assert.ok(bear.probabilities.down > bear.probabilities.up,
    `down=${bear.probabilities.down.toFixed(3)} up=${bear.probabilities.up.toFixed(3)}`);
});

test('probability engine: missing composite falls back to legacy fiiBias path', () => {
  const engine = new ProbabilityEngine();
  // No fiiCompositeScore → band defaults to 'Neutral'. Legacy fiiBias still consulted.
  const result = engine.computeProbability(baseMarketState());
  assert.equal(result.features.fiiCompositeBias, 'Neutral');
  assert.ok(result.probabilities.up > 0 && result.probabilities.down > 0);
});
