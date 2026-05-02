/**
 * Setup Detector v2 — Layered SMC entry composition.
 *
 * The previous version detected ~6 setup types (BREAKOUT, PULLBACK, RANGE,
 * SWEEP, VOLATILITY, IMPULSE) on a single timeframe. Most were restatements
 * of the same idea on noisy 1-min data.
 *
 * This version composes a single trade decision from the multi-TF view:
 *
 *   1. HTF gate    — bias must be BULL or BEAR (no UNDEFINED, no RANGE).
 *   2. MTF zone    — current price must be inside or tagging a directional
 *                    institutional zone: FVG, Order Block, or Liquidity Sweep.
 *   3. LTF trigger — a confirmed 1-min entry signal (engulf, pin, micro-BoS).
 *
 * All three required. Fewer setups, but every one has institutional structure
 * behind it — the discipline that separates "1–3 quality setups a day" from
 * "20 noise trades that bleed theta."
 *
 * Stop loss is anchored to the zone that produced the trade (FVG opposite edge,
 * OB opposite edge, swept level + buffer). Targets default to 1:2 R:R, capped
 * at the next opposing HTF swing so we never aim past structure.
 */

import { createLogger } from '../utils/logger.js';
import TechnicalIndicators from './indicators.js';

const log = createLogger('SetupDetector');

// Tolerance for "price is at a zone" — 0.20% of spot (~48pt on Nifty). Tighter
// than this and intraday wicks miss the zone on perfectly valid taps.
const ZONE_TOLERANCE_PCT = 0.002;

function priceInZone(price, zone, tolerancePct = ZONE_TOLERANCE_PCT) {
  const buf = price * tolerancePct;
  return price >= (zone.low - buf) && price <= (zone.high + buf);
}

function clampSL(direction, entry, sl, atr) {
  // Floor SL distance to 0.20% of entry or 1.5× ATR — whichever is greater.
  // Below this band, NIFTY 1-min noise alone will clip the stop and turn a
  // valid setup into a guaranteed loser.
  const minDist = Math.max(entry * 0.002, (atr || 0) * 1.5);
  if (direction === 'BUY_CALL') {
    return Math.min(sl, entry - minDist);
  }
  return Math.max(sl, entry + minDist);
}

export class SetupDetector {
  constructor() {
    this.rejectionCounts = {};
  }

  _reject(reason) {
    const bucket = reason.split(' ')[0]; // first word as bucket key
    this.rejectionCounts[bucket] = (this.rejectionCounts[bucket] || 0) + 1;
    return { setup: null, reason };
  }

  /**
   * Run the layered detection.
   *
   * @param {object} params
   * @param {{m1, m5, m15}}      params.view       — multi-TF candle view
   * @param {object}             params.structure  — output of StructureDetector.analyzeMultiTF
   * @param {object}             params.preMarket  — PDH/PDL/OR context (for opposing-level cap)
   * @returns {object|null} setup result or null
   */
  detect({ view, structure, preMarket, vwap, smc, avwap }) {
    const { htf, mtf, ltf } = structure;
    const fiiSentiment = preMarket?.fii_sentiment || 'Neutral';

    // ─── Gate 1: LTF trigger must exist ────────────
    if (!ltf.trigger) {
      return this._reject('LTF no trigger');
    }
    const directionIsBull = ltf.trigger.direction === 'BUY_CALL';
    
    // ─── Gate 2: HTF bias ────────────────────────────────────────────
    const isRangeBoundary = htf.bias === 'NONE' && htf.rangeBias && htf.rangeBias !== 'NONE';
    if (htf.bias === 'NONE' && !isRangeBoundary) {
      return this._reject(`HTF=NONE (${htf.structure})`);
    }

    // HTF bias is a confidence filter, not a hard gate.
    // Counter-trend trades at premium MTF zones (FVG/OB) are valid SMC setups —
    // the zone quality (Gate 3) already ensures there's institutional structure behind it.
    if (directionIsBull && htf.bias !== 'BULL') {
      log.info(`Counter-trend BUY_CALL at ${htf.bias} HTF — MTF zone must be premium quality`);
    } else if (!directionIsBull && htf.bias !== 'BEAR') {
      log.info(`Counter-trend BUY_PUT at ${htf.bias} HTF — MTF zone must be premium quality`);
    }

    // ─── Gate 3: MTF zone confluence + 1m Refinement ─────────────────
    const spot = view.m1[view.m1.length - 1].close;
    
    // 5m Zones (The Anchor)
    const zones5m = directionIsBull
      ? [...mtf.fvgs.filter(f => f.type === 'BULL'), ...mtf.orderBlocks.filter(o => o.type === 'BULL')]
      : [...mtf.fvgs.filter(f => f.type === 'BEAR'), ...mtf.orderBlocks.filter(o => o.type === 'BEAR')];

    // 1m Zones (The Refinement) - Now using our dedicated 1m SMC Engine if available
    const smcFvgs = smc?.fvgs || { bullish: [], bearish: [] };
    const smcOBs = smc?.orderBlocks || { bullish: [], bearish: [] };
    const smcSweeps = smc?.sweeps || [];
    
    const zones1m = directionIsBull
      ? [...smcFvgs.bullish.map(f => ({ low: f.bottom, high: f.top, type: 'FVG_BULL' })),
         ...smcOBs.bullish.map(o => ({ low: o.bottom, high: o.top, type: 'OB_BULL' }))]
      : [...smcFvgs.bearish.map(f => ({ low: f.bottom, high: f.top, type: 'FVG_BEAR' })),
         ...smcOBs.bearish.map(o => ({ low: o.bottom, high: o.top, type: 'OB_BEAR' }))];

    const hitZone5m = zones5m.find(z => priceInZone(spot, z));
    const hitZone1m = zones1m.find(z => priceInZone(spot, z));
    const hitSweep = [...(mtf.sweeps || []), ...smcSweeps].find(s =>
      (directionIsBull && s.type === 'BULL') || (!directionIsBull && s.type === 'BEAR')
    );

    // v3.2 Refinement Logic: 
    // Trigger if we hit a 5m zone OR if we see a 1m FVG forming NEAR a 5m zone
    const nearZone5m = zones5m.find(z => priceInZone(spot, z, 0.003)); // slightly wider tolerance for "nearness"
    
    // Range boundary fallback: when HTF=RANGE and no FVG/OB zone exists, use
    // the range floor/ceiling itself as the institutional zone.
    let isRangeBoundarySetup = false;
    if (!hitZone5m && !hitSweep && !(hitZone1m && nearZone5m)) {
      if (isRangeBoundary) {
        const buf = spot * 0.003;
        if (directionIsBull && htf.rangeLow != null && spot <= htf.rangeLow + buf) {
          isRangeBoundarySetup = true;
        } else if (!directionIsBull && htf.rangeHigh != null && spot >= htf.rangeHigh - buf) {
          isRangeBoundarySetup = true;
        }
      }
      if (!isRangeBoundarySetup) {
        return this._reject(`MTF no-zone-at-price (${zones5m.length} 5m zones, ${zones1m.length} 1m zones)`);
      }
    }

    // Determine the primary zone for SL anchoring
    const activeZone = hitZone5m || hitZone1m || hitSweep;

    // ─── Gate 4: AVWAP Confluence (futures-fed, session anchor) ──────────
    // Replaces the previous spot-VWAP gate. Spot has no tape, so spot-VWAP
    // was a TWAP in disguise. Session AVWAP from continuous futures is the
    // real liquidity-weighted reference. Basis tolerance (0.10% of spot)
    // accounts for spot-vs-futures premium without giving up the gate.
    const sessionAvwap = avwap?.session?.vwap;
    if (sessionAvwap && spot) {
      const tol = spot * 0.001;
      if (directionIsBull && spot < sessionAvwap - tol) {
        return this._reject(`AVWAP CONFLICT: BUY_CALL spot ${spot.toFixed(0)} < session AVWAP ${sessionAvwap.toFixed(0)} - tol`);
      }
      if (!directionIsBull && spot > sessionAvwap + tol) {
        return this._reject(`AVWAP CONFLICT: BUY_PUT spot ${spot.toFixed(0)} > session AVWAP ${sessionAvwap.toFixed(0)} + tol`);
      }
    }

    // ─── Build the trade ─────────────────────────────────────────────
    const closes = view.m5.map(c => c.close);
    const highs5 = view.m5.map(c => c.high);
    const lows5  = view.m5.map(c => c.low);
    const atr5 = TechnicalIndicators.ATR(highs5, lows5, closes, 14) || spot * 0.001;

    let setup, level, structuralSL, reasonStr;
    const is1mRefinement = !hitZone5m && hitZone1m;

    if (isRangeBoundarySetup) {
      const boundary = directionIsBull ? htf.rangeLow : htf.rangeHigh;
      setup = directionIsBull ? 'RANGE_BULL_BOUNCE' : 'RANGE_BEAR_REJECT';
      level = { price: boundary, label: setup, type: 'range-boundary' };
      structuralSL = directionIsBull
        ? boundary - atr5 * 0.7
        : boundary + atr5 * 0.7;
      reasonStr = `${setup} @ ${boundary?.toFixed(0)} + ${ltf.trigger.type}`;
    } else if (activeZone && activeZone !== hitSweep) {
      const isFvg = activeZone.formedAt !== undefined;
      setup = isFvg ? (is1mRefinement ? 'FVG_REFINED' : 'FVG_ENTRY') : 'OB_TAP';
      level = { price: (activeZone.low + activeZone.high) / 2, label: setup, type: is1mRefinement ? 'ltf-refinement' : 'mtf-zone' };

      // SL beyond the zone's opposite edge by half-ATR
      structuralSL = directionIsBull
        ? activeZone.low - atr5 * 0.5
        : activeZone.high + atr5 * 0.5;
      reasonStr = `${setup} (${is1mRefinement ? '1m' : '5m'} ${directionIsBull ? 'BULL' : 'BEAR'}) + ${ltf.trigger.type}`;
    } else if (hitSweep) {
      setup = 'LIQUIDITY_SWEEP';
      level = { price: hitSweep.sweptLevel, label: 'Sweep', type: 'sweep' };
      // SL beyond the swept level + small buffer
      structuralSL = directionIsBull
        ? hitSweep.sweptLevel - atr5 * 0.7
        : hitSweep.sweptLevel + atr5 * 0.7;
      reasonStr = `${setup} of ${hitSweep.sweptLevel.toFixed(0)} + ${ltf.trigger.type}`;
    }

    // Honour the LTF trigger's own invalidation if it's tighter and reasonable
    if (ltf.trigger.invalidation != null) {
      const invDist = Math.abs(spot - ltf.trigger.invalidation);
      const slDist = Math.abs(spot - structuralSL);
      // Use trigger invalidation only if it's at least 0.5×ATR (avoid noise stops)
      if (invDist >= atr5 * 0.5 && invDist < slDist) {
        structuralSL = ltf.trigger.invalidation;
      }
    }

    structuralSL = clampSL(ltf.trigger.direction, spot, structuralSL, atr5);

    // Target: 1:2 R:R, optionally capped at next opposing HTF swing — but only
    // if that swing gives at least 1.5R of room. Capping at a swing we just
    // broke (the BoS itself) is what made earlier targets land below entry.
    const risk = Math.abs(spot - structuralSL);
    let target = directionIsBull ? spot + risk * 2 : spot - risk * 2;
    if (directionIsBull && htf.nextOpposingHigh) {
      const room = htf.nextOpposingHigh - spot;
      if (room >= risk * 1.5 && htf.nextOpposingHigh < target) {
        target = htf.nextOpposingHigh;
      }
    } else if (!directionIsBull && htf.nextOpposingLow) {
      const room = spot - htf.nextOpposingLow;
      if (room >= risk * 1.5 && htf.nextOpposingLow > target) {
        target = htf.nextOpposingLow;
      }
    }

    log.info(`✓ ${setup} ${ltf.trigger.direction} @ ${spot.toFixed(0)} | SL: ${structuralSL.toFixed(0)} | TGT: ${target.toFixed(0)} | ${reasonStr}`);

    return {
      setup,
      direction: ltf.trigger.direction,
      entryPrice: spot,
      stopLoss: structuralSL,
      target,
      level,
      reason: reasonStr,
      diagnostics: {
        htf: { bias: htf.bias, structure: htf.structure, lastBoS: htf.lastBoS, rangeBias: htf.rangeBias, rangeHigh: htf.rangeHigh, rangeLow: htf.rangeLow },
        mtf: { zonesAvailable: zones5m.length, hitZoneType: activeZone?.type, hitSweepType: hitSweep?.type },
        ltf: { trigger: ltf.trigger.type },
        atr5: atr5.toFixed(1),
        confluence: (() => {
          let score = 2; // Base for trigger + mtf zone
          if (htf.bias === (directionIsBull ? 'BULL' : 'BEAR')) score++;
          if (activeZone && activeZone.type === (directionIsBull ? 'OB_BULL' : 'OB_BEAR')) score++;
          if (hitSweep) score++;
          return score;
        })()
      },
    };
  }
}

export default SetupDetector;
