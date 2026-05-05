import test from 'node:test';
import assert from 'node:assert/strict';
import { ConfluenceDetector } from '../src/analytics/confluence-detector.js';

test('ConfluenceDetector Clustering', () => {
  const snapshot = {
    avwap: { session: { vwap: 24000, sd: 50, bands: { upper1: 24050, lower1: 23950, upper2: 24100, lower2: 23900 } } },
    vp: { developing: { poc: 24005, vaHigh: 24060, vaLow: 23940 }, naked: [] }
  };
  const structure = { mtf: { fvgs: [{ type: 'BULL', high: 24010, low: 23990 }], orderBlocks: [], sweeps: [] } };
  
  // Use a high enough scoreThreshold or htf.bias to make them pass
  const zones = ConfluenceDetector.detect(snapshot, structure, { bias: 'BULL' }, { scoreThreshold: 1 });
  
  const bullZone = zones.find(z => z.direction === 'BULL');
  assert.ok(bullZone, 'Should have a bull zone');
  assert.ok(bullZone.contributors.some(c => c.label === 'session_vwap'));
  assert.ok(bullZone.contributors.some(c => c.label === 'poc'));
});

test('ConfluenceDetector Scoring', () => {
  const snapshot = {
    avwap: { session: { vwap: 24000, sd: 50, bands: { upper1: 24050, lower1: 23950, upper2: 24100, lower2: 23900 } } },
    vp: { developing: { poc: 24005 }, naked: [] }
  };
  const structure = { mtf: { fvgs: [{ type: 'BULL', high: 24015, low: 24005 }], orderBlocks: [], sweeps: [] } };
  
  const zones = ConfluenceDetector.detect(snapshot, structure, { bias: 'BULL' });
  const zone = zones.find(z => z.direction === 'BULL');
  
  assert.ok(zone);
  // Score: 1(vwap) + 1(poc) + 1(fvg) + 1(bias) + 1(tri) = 5
  assert.equal(zone.score, 5);
});

test('ConfluenceDetector Invalidation - Structural', () => {
  const s = { avwap: {}, vp: { developing: {} } };
  const str = { mtf: { fvgs: [{ type: 'BULL', high: 24050, low: 24000 }] } };
  const z = ConfluenceDetector.detect(s, str, {}, { scoreThreshold: 1 });
  assert.equal(z[0].invalidation, 24000);
});

test('ConfluenceDetector Invalidation - AVWAP', () => {
  // Use price levels that won't cluster or be suppressed
  const s = { 
    avwap: { session: { vwap: 24000, sd: 50, bands: { upper1: 24050, lower1: 23950, upper2: 24100, lower2: 23900 } } },
    vp: { developing: { poc: 20000 } } // Far away
  };
  const str = { mtf: { fvgs: [] } };
  const z = ConfluenceDetector.detect(s, str, {}, { scoreThreshold: 1 });
  
  // There should be a BULL zone around 23950 (lower1)
  const bull = z.find(z => z.direction === 'BULL' && z.priceLow < 23960);
  assert.ok(bull);
  assert.equal(bull.invalidation, 23900);
});

test('ConfluenceDetector Invalidation - VP Fallback', () => {
  const s = { avwap: {}, vp: { developing: { poc: 24000, vaLow: 23900 } } };
  const str = { mtf: { fvgs: [] } };
  const z = ConfluenceDetector.detect(s, str, {}, { scoreThreshold: 1 });
  
  // BULL zone at vaLow (23900)
  const bull = z.find(z => z.direction === 'BULL' && z.priceLow === 23900);
  assert.ok(bull);
  assert.equal(bull.invalidation, 23900 - 23900 * 0.002);
});

test('ConfluenceDetector Chop Suppression', () => {
  const snapshot = {
    avwap: { session: { vwap: 24000, sd: 50, bands: { upper1: 24050, lower1: 23950, upper2: 24100, lower2: 23900 } } },
    vp: { developing: { poc: 24000 }, naked: [] }
  };
  const structure = { mtf: { fvgs: [], orderBlocks: [], sweeps: [] } };
  
  // Only vwap and poc (Neutral) at 24000. No exclusive levels.
  const zones = ConfluenceDetector.detect(snapshot, structure, {}, { scoreThreshold: 1 });
  // Should have NO zone at 24000.
  const chopZone = zones.find(z => Math.abs(z.priceLow - 24000) < 10);
  assert.ok(!chopZone, 'Should suppress neutral chop zone at 24000');
});
