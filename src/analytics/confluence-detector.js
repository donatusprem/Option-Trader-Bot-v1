/**
 * Confluence Detector v3 — Stateless Level Clustering.
 * 
 * Takes a context snapshot and structure analysis, identifies candidate levels,
 * clusters them within 0.20%, and scores them.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('ConfluenceDetector');

// 0.20% of Nifty (~48pt @ 24,000)
const CLUSTER_TOLERANCE_PCT = 0.002;

export class ConfluenceDetector {
  /**
   * Detect confluence zones.
   * 
   * @param {object} snapshot - From ContextEngine.getSnapshot()
   * @param {object} structure - From StructureDetector.analyzeMultiTF()
   * @returns {Array} zones - [{ priceLow, priceHigh, direction, score, contributors }]
   */
  detect(snapshot, structure) {
    const candidates = this._collectCandidates(snapshot, structure);
    const zones = this._cluster(candidates);
    
    // Filter and sort by score
    return zones
      .filter(z => z.score >= 2)
      .sort((a, b) => b.score - a.score);
  }

  _collectCandidates(snapshot, structure) {
    const candidates = [];

    // 1. AVWAP Anchors
    for (const [name, data] of Object.entries(snapshot.avwap)) {
      candidates.push({ price: data.vwap, type: 'AVWAP', name, score: 1 });
      // Only add bands as low-weight contributors if they are within relevant range?
      // For now, let's stick to the anchor itself.
    }

    // 2. Volume Profile
    if (snapshot.vp.poc) candidates.push({ price: snapshot.vp.poc, type: 'VP_POC', score: 1.5 });
    if (snapshot.vp.vaHigh) candidates.push({ price: snapshot.vp.vaHigh, type: 'VP_VAH', score: 1 });
    if (snapshot.vp.vaLow) candidates.push({ price: snapshot.vp.vaLow, type: 'VP_VAL', score: 1 });

    // 3. Structure (HTF & MTF)
    const { htf, mtf } = structure;
    
    // HTF BoS Levels
    if (htf.lastBoS?.level) {
      candidates.push({ price: htf.lastBoS.level, type: 'HTF_BOS', score: 1.5 });
    }
    
    // MTF Zones (FVG/OB)
    if (mtf.orderBlocks) {
      mtf.orderBlocks.forEach(ob => {
        candidates.push({ 
          price: (ob.high + ob.low) / 2, 
          type: 'OB', 
          direction: ob.type === 'BULL' ? 'LONG' : 'SHORT',
          score: 1.5 
        });
      });
    }
    
    if (mtf.fvgs) {
      mtf.fvgs.forEach(fvg => {
        candidates.push({ 
          price: (fvg.high + fvg.low) / 2, 
          type: 'FVG', 
          direction: fvg.type === 'BULL' ? 'LONG' : 'SHORT',
          score: 1 
        });
      });
    }

    return candidates;
  }

  _cluster(candidates) {
    if (candidates.length === 0) return [];

    // Sort candidates by price
    const sorted = [...candidates].sort((a, b) => a.price - b.price);
    const zones = [];
    
    let currentZone = null;

    for (const c of sorted) {
      if (!currentZone) {
        currentZone = this._createNewZone(c);
        continue;
      }

      // Check if candidate is within tolerance of the zone center
      const center = (currentZone.priceLow + currentZone.priceHigh) / 2;
      const tol = center * CLUSTER_TOLERANCE_PCT;

      if (Math.abs(c.price - center) <= tol) {
        // Add to existing zone
        currentZone.contributors.push(c);
        currentZone.score += c.score;
        currentZone.priceLow = Math.min(currentZone.priceLow, c.price);
        currentZone.priceHigh = Math.max(currentZone.priceHigh, c.price);
        
        // Directional bias for the zone
        if (c.direction) currentZone.direction = c.direction;
      } else {
        // Start new zone
        zones.push(currentZone);
        currentZone = this._createNewZone(c);
      }
    }

    if (currentZone) zones.push(currentZone);

    // Refine zones: Add a buffer to the price range to create a "tradeable zone"
    return zones.map(z => {
      const buf = (z.priceLow + z.priceHigh) / 2 * 0.001; // 0.10% additional buffer
      return {
        ...z,
        priceLow: z.priceLow - buf,
        priceHigh: z.priceHigh + buf,
        invalidation: z.direction === 'LONG' ? z.priceLow - buf * 2 : z.priceHigh + buf * 2
      };
    });
  }

  _createNewZone(c) {
    return {
      priceLow: c.price,
      priceHigh: c.price,
      score: c.score,
      direction: c.direction || 'NEUTRAL',
      contributors: [c]
    };
  }
}

export default ConfluenceDetector;
