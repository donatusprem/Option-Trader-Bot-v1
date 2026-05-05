/**
 * Confluence Detector v3 — Stateless Level Clustering.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('ConfluenceDetector');

export class ConfluenceDetector {
  /**
   * Detect confluence zones.
   */
  static detect(snapshot, structure, htf = {}, opts = {}) {
    const zoneTolerancePct = opts.zoneTolerancePct || 0.002;
    const scoreThreshold = opts.scoreThreshold || 2;

    const bullLevels = [];
    const bearLevels = [];

    this._collectLevels(snapshot, structure, bullLevels, bearLevels);

    const bullZones = this._cluster(bullLevels, 'BULL', zoneTolerancePct);
    const bearZones = this._cluster(bearLevels, 'BEAR', zoneTolerancePct);

    let allZones = [...bullZones, ...bearZones];
    allZones = allZones.map(z => this._scoreZone(z, htf));
    allZones = allZones.filter(z => z.score >= scoreThreshold);

    const finalZones = this._suppressChop(allZones, zoneTolerancePct);

    return finalZones.map(z => ({
      ...z,
      invalidation: this._calculateInvalidation(z)
    })).sort((a, b) => b.score - a.score);
  }

  static _collectLevels(snapshot, structure, bull, bear) {
    if (snapshot.avwap) {
      for (const [name, data] of Object.entries(snapshot.avwap)) {
        const shared = { kind: 'avwap', name, u2: data.bands.upper2, l2: data.bands.lower2 };
        
        // Mid (Both)
        const mid = { ...shared, price: data.vwap, label: `${name}_vwap`, weight: 1 };
        bull.push(mid);
        bear.push(mid);

        // Bands (Directional)
        bull.push({ ...shared, price: data.bands.lower1, label: `${name}_l1`, weight: 1, side: 'lower' });
        bear.push({ ...shared, price: data.bands.upper1, label: `${name}_u1`, weight: 1, side: 'upper' });
      }
    }

    if (snapshot.vp) {
      const dev = snapshot.vp.developing;
      if (dev && dev.poc) {
        const poc = { price: dev.poc, kind: 'vp', label: 'poc', weight: 1 };
        bull.push(poc);
        bear.push(poc);
        if (dev.vaHigh) bear.push({ price: dev.vaHigh, kind: 'vp', label: 'vah', weight: 1, side: 'upper' });
        if (dev.vaLow) bull.push({ price: dev.vaLow, kind: 'vp', label: 'val', weight: 1, side: 'lower' });
      }
      if (snapshot.vp.naked) {
        snapshot.vp.naked.forEach(n => {
          const lvl = { price: n.poc, kind: 'vp', label: 'naked', weight: 1 };
          bull.push(lvl);
          bear.push(lvl);
        });
      }
    }

    const mtf = structure.mtf || {};
    if (mtf.fvgs) {
      mtf.fvgs.forEach(fvg => {
        const lvl = { price: (fvg.high + fvg.low) / 2, kind: 'structural', label: 'fvg', weight: 1, high: fvg.high, low: fvg.low };
        if (fvg.type === 'BULL') bull.push(lvl); else bear.push(lvl);
      });
    }
    if (mtf.orderBlocks) {
      mtf.orderBlocks.forEach(ob => {
        const lvl = { price: (ob.high + ob.low) / 2, kind: 'structural', label: 'ob', weight: 1, high: ob.high, low: ob.low };
        if (ob.type === 'BULL') bull.push(lvl); else bear.push(lvl);
      });
    }
    if (mtf.sweeps) {
      mtf.sweeps.forEach(s => {
        const lvl = { price: s.sweptLevel, kind: 'structural', label: 'sweep', weight: 1, high: s.sweptLevel, low: s.sweptLevel };
        if (s.type === 'BULL') bull.push(lvl); else bear.push(lvl);
      });
    }
  }

  static _cluster(levels, direction, tolerance) {
    if (levels.length === 0) return [];
    const sorted = [...levels].sort((a, b) => a.price - b.price);
    const zones = [];
    let current = null;

    for (const l of sorted) {
      if (!current) {
        current = { priceLow: l.price, priceHigh: l.price, direction, contributors: [l] };
        continue;
      }
      const mid = (current.priceLow + current.priceHigh) / 2;
      if (l.price <= current.priceHigh + mid * tolerance) {
        current.contributors.push(l);
        current.priceHigh = l.price;
      } else {
        zones.push(current);
        current = { priceLow: l.price, priceHigh: l.price, direction, contributors: [l] };
      }
    }
    if (current) zones.push(current);
    return zones;
  }

  static _scoreZone(zone, htf) {
    let score = 0;
    const kinds = new Set();
    zone.contributors.forEach(c => {
      score += (c.weight || 1);
      kinds.add(c.kind);
    });
    if (zone.direction === htf.bias) score += 1;
    if (kinds.has('avwap') && kinds.has('vp') && kinds.has('structural')) score += 1;
    return { ...zone, score };
  }

  static _suppressChop(allZones, tolerance) {
    const bullZones = allZones.filter(z => z.direction === 'BULL');
    const bearZones = allZones.filter(z => z.direction === 'BEAR');
    const suppressedB = new Set();
    const suppressedS = new Set();

    for (let i = 0; i < bullZones.length; i++) {
      for (let j = 0; j < bearZones.length; j++) {
        const b = bullZones[i];
        const s = bearZones[j];
        const midB = (b.priceLow + b.priceHigh) / 2;
        const midS = (s.priceLow + s.priceHigh) / 2;
        
        if (Math.abs(midB - midS) < midB * (tolerance / 2)) {
          const bExc = b.contributors.some(c => c.side === 'lower' || (c.kind === 'structural' && c.direction === 'BULL'));
          const sExc = s.contributors.some(c => c.side === 'upper' || (c.kind === 'structural' && c.direction === 'BEAR'));
          if (!bExc && !sExc) {
            suppressedB.add(i);
            suppressedS.add(j);
          }
        }
      }
    }

    const filtered = [];
    bullZones.forEach((z, i) => { if (!suppressedB.has(i)) filtered.push(z); });
    bearZones.forEach((z, i) => { if (!suppressedS.has(i)) filtered.push(z); });
    return filtered;
  }

  static _calculateInvalidation(zone) {
    const structural = zone.contributors.filter(c => c.kind === 'structural');
    if (structural.length > 0) {
      return zone.direction === 'BULL' ? Math.min(...structural.map(c => c.low)) : Math.max(...structural.map(c => c.high));
    }
    const avwap = zone.contributors.find(c => c.kind === 'avwap' && (c.u2 || c.l2));
    if (avwap) return zone.direction === 'BULL' ? avwap.l2 : avwap.u2;
    const mid = (zone.priceLow + zone.priceHigh) / 2;
    return zone.direction === 'BULL' ? zone.priceLow - mid * 0.002 : zone.priceHigh + mid * 0.002;
  }
}

export default ConfluenceDetector;
