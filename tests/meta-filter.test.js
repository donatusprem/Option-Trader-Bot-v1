import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert';
import { MetaFilter } from '../src/analytics/meta-filter.js';

describe('MetaFilter', () => {
  describe('Feature Extraction', () => {
    it('extracts features from trade and market data', () => {
      const filter = new MetaFilter({ enabled: false }); // Disabled to skip model loading
      
      const trade = {
        setupType: 'FVG',
        signal: { score: 3 },
        vwap: { sessionVWAP: 22500 },
        timestamp: '2026-05-04T10:00:00Z',
      };
      
      const regime = { regime: 'TRENDING_UP' };
      const marketData = {
        niftySpot: 22600,
        indiaVIX: 18,
        historicalCandles: [
          { close: 22500 }, { close: 22550 }, { close: 22600 }
        ],
      };

      const features = filter.extractFeatures(trade, regime, marketData);

      assert.strictEqual(features.confluence, 3);
      assert.strictEqual(features.zoneType, 0); // FVG = 0
      assert.strictEqual(features.vix, 18);
      assert.strictEqual(features.regime, 0); // TRENDING_UP = 0
    });

    it('handles missing trade data gracefully', () => {
      const filter = new MetaFilter({ enabled: false });
      
      const trade = {};
      const regime = {};
      const marketData = {};

      const features = filter.extractFeatures(trade, regime, marketData);

      assert.strictEqual(features.confluence, 0);
      assert.strictEqual(features.vix, 20); // default
    });
  });

  describe('Scoring (No Model)', () => {
    it('approves trade when disabled (no model)', () => {
      const filter = new MetaFilter({ enabled: false });
      
      const result = filter.score({}, {}, {});
      
      assert.strictEqual(result.approved, true);
      assert.strictEqual(result.reason, 'meta-filter-disabled');
    });

    it('returns disabled state when no model loaded', () => {
      const filter = new MetaFilter({ enabled: true });
      
      const info = filter.getInfo();
      
      assert.strictEqual(info.enabled, false); // Disabled when no model
      assert.strictEqual(info.loaded, false);
    });
  });

  describe('Feature Encoding', () => {
    it('encodes zone types correctly', () => {
      const filter = new MetaFilter({ enabled: false });
      
      assert.strictEqual(filter._encodeZoneType('FVG'), 0);
      assert.strictEqual(filter._encodeZoneType('OrderBlock'), 1);
      assert.strictEqual(filter._encodeZoneType('LiquiditySweep'), 2);
      assert.strictEqual(filter._encodeZoneType('Unknown'), 4);
    });

    it('encodes regimes correctly', () => {
      const filter = new MetaFilter({ enabled: false });
      
      assert.strictEqual(filter._encodeRegime('TRENDING_UP'), 0);
      assert.strictEqual(filter._encodeRegime('TRENDING_DOWN'), 1);
      assert.strictEqual(filter._encodeRegime('BREAKOUT'), 2);
      assert.strictEqual(filter._encodeRegime('RANGEBOUND'), 3);
      assert.strictEqual(filter._encodeRegime('UNKNOWN'), 5);
    });

    it('calculates time of day correctly', () => {
      const filter = new MetaFilter({ enabled: false });
      
      // 10:00 IST = 4:30 UTC + 5.5 = 10 -> period 0
      assert.strictEqual(filter._extractTimeOfDay('2026-05-04T04:30:00Z'), 0); // 9:15-11:00
      // 12:00 IST = 6:30 UTC + 5.5 = 12 -> period 1
      assert.strictEqual(filter._extractTimeOfDay('2026-05-04T06:30:00Z'), 1); // 11:00-13:00
      // 14:00 IST = 8:30 UTC + 5.5 = 14 -> period 2
      assert.strictEqual(filter._extractTimeOfDay('2026-05-04T08:30:00Z'), 2); // 13:00-15:00
      // 16:00 IST = 10:30 UTC + 5.5 = 16 -> period 3
      assert.strictEqual(filter._extractTimeOfDay('2026-05-04T10:30:00Z'), 3); // 15:00-15:30
    });
  });

  describe('Configuration', () => {
    it('accepts custom minScore', () => {
      const filter = new MetaFilter({ minScore: 0.7 });
      
      assert.strictEqual(filter.minScore, 0.7);
    });

    it('provides correct config in getInfo', () => {
      const filter = new MetaFilter({ 
        enabled: true, 
        minScore: 0.6,
        confluenceWeight: 0.3,
      });
      
      const info = filter.getInfo();
      
      assert.strictEqual(info.config.minScore, 0.6);
      assert.strictEqual(info.config.confluenceWeight, 0.3);
    });
  });
});