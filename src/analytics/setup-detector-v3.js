/**
 * Setup Detector v3 — Confluence-First Strategy.
 * 
 * Unlike v2 which was "Trigger-First, then Gate", v3 is "Zone-First".
 * 1. Find high-probability Confluence Zones (Score >= 2).
 * 2. If Price is inside a Zone, wait for LTF Confirmation (Trigger).
 * 3. Calculate dynamic SL/Target based on the Zone boundaries.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';

const log = createLogger('SetupDetectorV3');

export class SetupDetectorV3 {
  constructor() {
    this.rejectionCounts = {};
  }

  _reject(reason) {
    const bucket = reason.split(' ')[0];
    this.rejectionCounts[bucket] = (this.rejectionCounts[bucket] || 0) + 1;
    return { setup: null, reason };
  }

  /**
   * Run the confluence-based detection.
   * 
   * @param {object} params
   * @param {{m1, m5}}           params.view      - multi-TF candle view
   * @param {Array}              params.zones     - From ConfluenceDetector.detect()
   * @param {object}             params.structure - From StructureDetector.analyzeMultiTF()
   * @returns {object|null} setup result or null
   */
  detect({ view, zones, structure }) {
    if (!zones || zones.length === 0) {
      return this._reject('No confluence zones');
    }

    const spot = view.m1[view.m1.length - 1].close;
    const { ltf, htf } = structure;

    // 1. Find if we are in a zone
    const activeZone = zones.find(z => spot >= z.priceLow && spot <= z.priceHigh);
    
    if (!activeZone) {
      return this._reject('Price not in zone');
    }

    // 2. Check for LTF Trigger
    if (!ltf.trigger) {
      return this._reject('Zone hit, no LTF trigger');
    }

    // 3. Align Direction
    // If zone has a bias (LONG/SHORT), trigger must match.
    // If zone is NEUTRAL, trigger defines the bias.
    const direction = ltf.trigger.direction;
    if (activeZone.direction !== 'NEUTRAL' && activeZone.direction !== (direction === 'BUY_CALL' ? 'LONG' : 'SHORT')) {
      return this._reject('Trigger-Zone bias conflict');
    }

    // 4. Build Trade
    const atr5 = TechnicalIndicators.ATR(
      view.m5.map(c => c.high),
      view.m5.map(c => c.low),
      view.m5.map(c => c.close),
      14
    ) || spot * 0.001;

    // SL is at the invalidation level of the zone or the trigger
    let sl = activeZone.invalidation;
    if (ltf.trigger.invalidation) {
      // Use the safer (further) SL? Or the tighter one if it's protected by the zone?
      // For institutional safety, we use the zone invalidation.
    }

    // Risk calculation
    const risk = Math.abs(spot - sl);
    const minRisk = spot * 0.002; // 0.20% floor
    if (risk < minRisk) {
      sl = direction === 'BUY_CALL' ? spot - minRisk : spot + minRisk;
    }

    const target = direction === 'BUY_CALL' ? spot + risk * 2 : spot - risk * 2;

    const setupName = `CONFLUENCE_${activeZone.direction}_${activeZone.score.toFixed(0)}`;
    const reason = `Score ${activeZone.score.toFixed(1)} Zone (${activeZone.contributors.length} levels) + ${ltf.trigger.type}`;

    log.info(`✓ ${setupName} ${direction} @ ${spot.toFixed(0)} | Score: ${activeZone.score.toFixed(1)} | SL: ${sl.toFixed(0)} | TGT: ${target.toFixed(0)}`);

    return {
      setup: setupName,
      direction,
      entryPrice: spot,
      stopLoss: sl,
      target,
      score: activeZone.score,
      reason,
      diagnostics: {
        zoneScore: activeZone.score,
        contributors: activeZone.contributors.map(c => c.type),
        trigger: ltf.trigger.type,
        htfBias: htf.bias
      }
    };
  }
}

export default SetupDetectorV3;
