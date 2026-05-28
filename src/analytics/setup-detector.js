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
import { compositeBand } from './proba-features.js';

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
    log.info(`Setup rejected: ${reason}`);
    return { setup: null, reason };
  }

  getRejectionSummary() {
    return this.rejectionCounts;
  }

  /**
   * Run the layered detection with STRUCTURED DISCRETION.
   *
   * Philosophy: Rules define the setup → Discretion filters → Risk rules execute
   *
   * @param {object} params
   * @param {{m1, m5, m15}}      params.view       — multi-TF candle view
   * @param {object}             params.structure  — output of StructureDetector.analyzeMultiTF
   * @param {object}             params.preMarket  — PDH/PDL/OR context
   * @param {object}            params.probability — probability engine output (optional)
   * @param {object}            params.strategyParams — regime-specific strategy params
   * @param {object}            params.volumeProfile — VP data (poc, vah, val)
   * @returns {object|null} setup result or null
   */
  detect({ view, structure, preMarket, vwap, smc, avwap, probability, strategyParams, volumeProfile }) {
    const { htf, mtf, ltf } = structure;
    const fiiSentiment = preMarket?.fii_sentiment || 'Neutral';
    
    // Get regime-specific parameters for adaptive filtering
    const mtfStrictness = strategyParams?.mtfStrictness ?? 0.3;
    const requireLtfTrigger = strategyParams?.requireLtfTrigger ?? false;
    
    // ─── VOLUME PROFILE CONFluence ─────────────────────────────────────────
    // Use POC/VAH/VAL + Options Volume as additional confluence for entry
    const vpPoc = volumeProfile?.poc || null;
    const vpVah = volumeProfile?.vah || null;
    const vpVal = volumeProfile?.val || null;
    const spotForVp = view.m1[view.m1.length - 1]?.close;
    
    // Futures VP confluence (POC based)
    let vpConfluence = 0;
    if (spotForVp && vpPoc) {
      const distToPoc = Math.abs(spotForVp - vpPoc) / spotForVp;
      if (distToPoc < 0.001) vpConfluence = 0.3; // within 0.1%
      else if (distToPoc < 0.003) vpConfluence = 0.15; // within 0.3%
    }
    
    // Options Volume Confluence - high options volume = more institutional interest
    let optionsConfluence = 0;
    const optTotal = volumeProfile?.optionsTotal || 0;
    const optPCR = volumeProfile?.optionsPCR || 1;
    if (optTotal > 100000) { // Threshold for significant options activity
      // High volume = institutional interest - boost confidence
      // PCR indicates directional bias: >1.5 = PE heavy (bearish), <0.7 = CE heavy (bullish)
      if (optPCR >= 0.8 && optPCR <= 1.3) {
        optionsConfluence = 0.2; // balanced - moderate boost
      } else if (optPCR > 1.5) {
        optionsConfluence = 0.15; // PE heavy - some bearish interest
      } else if (optPCR < 0.7) {
        optionsConfluence = 0.15; // CE heavy - some bullish interest
      }
    }
    
    const totalConfluence = vpConfluence + optionsConfluence;
    
    // ─── DISCRETIONARY LAYER: Probability-weighted entry ────────────────
    // Get probability confidence: 0 = no idea, 1 = very confident
    // Also factor in Volume Profile + Options Volume confluence
    const probData = probability || view?.probability;
    let baseProbConf = probData ? Math.abs(probData.directionalProbability - 0.5) * 2 : 0;
    
    // Add ALL confluence sources to probability confidence
    const probConf = Math.min(1.0, baseProbConf + totalConfluence);
    const probDirection = probData?.directionalProbability > 0.5 ? 'BULL' : 'BEAR';
    
    // ─── Gate 1: LTF trigger must exist ────────────
    if (!ltf.trigger && requireLtfTrigger) {
      // DISCRETIONARY OVERRIDE: High probability + trending regime can skip weak LTF
      if (probConf > 0.7 && htf.bias !== 'NONE') {
        log.info(`Discretionary override: high prob (${(probConf*100).toFixed(0)}%) compensates for no LTF trigger`);
        // Continue with HTF direction as trigger
      } else {
        return this._reject('LTF no trigger');
      }
    }
    const directionIsBull = (ltf.trigger?.direction || (probDirection === 'BULL' ? 'BUY_CALL' : 'BUY_PUT')) === 'BUY_CALL';
    
    // --- Institutional Watchdog: Macro Proximity Penalty (scaled to 0-10) ---
    let macroPenalty = 0;
    if (preMarket?.macro) {
      const { pdh, pdl, pivot, r1, s1 } = preMarket.macro;
      const buf = spotForVp * 0.001; // ~24pt buffer
      if (directionIsBull) {
        if (spotForVp >= pdh - buf && spotForVp <= pdh + buf) macroPenalty += 3;
        if (spotForVp >= r1 - buf && spotForVp <= r1 + buf) macroPenalty += 2;
      } else {
        if (spotForVp <= pdl + buf && spotForVp >= pdl - buf) macroPenalty += 3;
        if (spotForVp <= s1 + buf && spotForVp >= s1 - buf) macroPenalty += 2;
      }
      if (Math.abs(spotForVp - pivot) < buf) macroPenalty += 2;
    }

    // --- Institutional Memory: Pattern Similarity Bonus (scaled to match: -3 to +3) ---
    const memoryBonus = preMarket?.memoryBonus || 0;

    // --- Phase 3: Macro Composite Alignment ---
    // Hard reject only on strong contradiction (|score| ≥ 0.5 against trade
    // direction). Mild composite leaves HTF/MTF/LTF rules in charge.
    const compScore = (typeof preMarket?.fiiComposite?.score === 'number')
      ? preMarket.fiiComposite.score : null;
    if (compScore !== null) {
      if (directionIsBull && compScore <= -0.5) {
        return this._reject(`COMPOSITE CONFLICT: BUY_CALL with strongly-bearish macro (${compScore.toFixed(2)})`);
      }
      if (!directionIsBull && compScore >= 0.5) {
        return this._reject(`COMPOSITE CONFLICT: BUY_PUT with strongly-bullish macro (${compScore.toFixed(2)})`);
      }
    }
    let compositeBonus = 0;
    if (compScore !== null) {
      if (directionIsBull) {
        if (compScore >= 0.5) compositeBonus = 1;
        else if (compScore >= 0.2) compositeBonus = 0.5;
      } else {
        if (compScore <= -0.5) compositeBonus = 1;
        else if (compScore <= -0.2) compositeBonus = 0.5;
      }
    }

    // Gate: base confluence must be > 1.5 after penalties
    let baseConfluence = 2; // base score
    if (htf.bias === (directionIsBull ? 'BULL' : 'BEAR')) baseConfluence++;

    const finalScore = baseConfluence - macroPenalty + memoryBonus + compositeBonus;
    if (finalScore < 1.5) {
      return this._reject(`MACRO/MEMORY CONFLICT: score ${baseConfluence} - penalty ${macroPenalty} + bonus ${memoryBonus} + composite ${compositeBonus} = ${finalScore} < 1.5`);
    }

    // ─── VP Hard-Reject Gate: EXTREME zone = institutional adverse selection ───
    // If spot is above VAH+buffer or below VAL-buffer, the move may already be
    // exhausted — the "dumb money" filled at the extreme and smart money is
    // already distributing. Reject these entries; wait for reversion inside the VA.
    if (vpVah && vpVal && spotForVp) {
      const buffer = (vpVah - vpVal) * (strategyParams?.vpBufferPct ?? 0.005);
      const upperEdge = vpVah + buffer;
      const lowerEdge = vpVal - buffer;
      if (spotForVp > upperEdge) {
        return this._reject(`VP EXTREME ZONE: spot (${spotForVp.toFixed(0)}) above VAH+buffer (${upperEdge.toFixed(0)}), price may be exhausted`);
      }
      if (spotForVp < lowerEdge) {
        return this._reject(`VP EXTREME ZONE: spot (${spotForVp.toFixed(0)}) below VAL-buffer (${lowerEdge.toFixed(0)}), price may be exhausted`);
      }
    }

    // ─── Gate 2: Bias must be confirmed ────────────
    if (htf.bias === 'NONE' || htf.bias === 'RANGE') return this._reject('HTF no-bias');

// ─── Gate 2: STRICT HTF DIRECTION ALIGNMENT ─────────────────
// STRICT: Only take CALLS in BULL trends, PUTS in BEAR trends
const isRangeBoundary = htf.bias === 'NONE' && htf.rangeBias && htf.rangeBias !== 'NONE';
if (htf.bias === 'NONE' && !isRangeBoundary) {
  return this._reject(`HTF=NONE (${htf.structure})`);
}

// STRICT: Reject counter-trend trades at the gate level
if (directionIsBull && htf.bias !== 'BULL') {
  return this._reject(`COUNTER_TREND: BUY_CALL at ${htf.bias} HTF`);
}
if (!directionIsBull && htf.bias !== 'BEAR') {
  return this._reject(`COUNTER_TREND: BUY_PUT at ${htf.bias} HTF`);
}

    // ─── Gate 3: MTF zone confluence + 1m Refinement ─────────────────
    // Adaptive: Use regime-specific mtfStrictness + probability confidence
    const spot = view.m1[view.m1.length - 1].close;
    
    // Base tolerance from regime (0.5 = normal, <0.5 = stricter, >0.5 = more permissive)
    // Then modulate by probability confidence
    const baseTolerance = 0.003 + (1 - mtfStrictness) * 0.004; // stricter = smaller tolerance
    const mtfRelaxation = probConf > 0.6 ? baseTolerance * 2 : baseTolerance;
    
    // 5m Zones (The Anchor)
    const zones5m = directionIsBull
      ? [
          ...mtf.fvgs.filter(f => f.type === 'BULL').map(f => ({ ...f, kind: 'FVG' })),
          ...mtf.orderBlocks.filter(o => o.type === 'BULL').map(o => ({ ...o, kind: 'OB' })),
          ...(mtf.breakerBlocks ? mtf.breakerBlocks.filter(b => b.type === 'BULL').map(b => ({ ...b, kind: 'BREAKER' })) : [])
        ]
      : [
          ...mtf.fvgs.filter(f => f.type === 'BEAR').map(f => ({ ...f, kind: 'FVG' })),
          ...mtf.orderBlocks.filter(o => o.type === 'BEAR').map(o => ({ ...o, kind: 'OB' })),
          ...(mtf.breakerBlocks ? mtf.breakerBlocks.filter(b => b.type === 'BEAR').map(b => ({ ...b, kind: 'BREAKER' })) : [])
        ];

    // 1m Zones (The Refinement)
    const smcFvgs = smc?.fvgs || { bullish: [], bearish: [] };
    const smcOBs = smc?.orderBlocks || { bullish: [], bearish: [] };
    const smcSweeps = smc?.sweeps || [];
    
    const zones1m = directionIsBull
      ? [
          ...smcFvgs.bullish.map(f => ({ low: f.bottom, high: f.top, type: 'FVG_BULL', kind: 'FVG' })),
          ...smcOBs.bullish.map(o => ({ low: o.bottom, high: o.top, type: 'OB_BULL', kind: 'OB' }))
        ]
      : [
          ...smcFvgs.bearish.map(f => ({ low: f.bottom, high: f.top, type: 'FVG_BEAR', kind: 'FVG' })),
          ...smcOBs.bearish.map(o => ({ low: o.bottom, high: o.top, type: 'OB_BEAR', kind: 'OB' }))
        ];

    // Use adaptive tolerance
    const hitZone5m = zones5m.find(z => priceInZone(spot, z));
    const hitZone1m = zones1m.find(z => priceInZone(spot, z));
    const hitSweep = [...(mtf.sweeps || []), ...smcSweeps].find(s =>
      (directionIsBull && s.type === 'BULL') || (!directionIsBull && s.type === 'BEAR')
    );
    
    // Adaptive nearZone tolerance
    const nearZone5m = zones5m.find(z => priceInZone(spot, z, mtfRelaxation));
    
    let isRangeBoundarySetup = false;
    // ML-Adaptive: More permissive - allow near-zone as sufficient
    const hasAnyConfluence = hitZone5m || hitSweep || nearZone5m || (hitZone1m && zones5m.length > 0);
    
    if (!hasAnyConfluence) {
      if (isRangeBoundary) {
        const buf = spot * 0.005; // wider buffer
        if (directionIsBull && htf.rangeLow != null && spot <= htf.rangeLow + buf) {
          isRangeBoundarySetup = true;
        } else if (!directionIsBull && htf.rangeHigh != null && spot >= htf.rangeHigh - buf) {
          isRangeBoundarySetup = true;
        }
      }
      // Soft fallback: allow if any 5m structure exists (FVG, OB, or sweep in direction)
      const hasAnyStructure = zones5m.length > 0 || (mtf.sweeps?.length ?? 0) > 0;
      
      // DISCRETIONARY OVERRIDE: Very high probability confidence can compensate for weak MTF
      if (!isRangeBoundarySetup && probConf > 0.75) {
        log.info(`Discretionary override: high probability (${(probConf*100).toFixed(0)}%) allows weak MTF confluence`);
        isRangeBoundarySetup = true;
      } else if (!isRangeBoundarySetup && hasAnyStructure) {
        log.info(`MTF permissive: allowing ${directionIsBull ? 'CALL' : 'PUT'} with partial confluence`);
        isRangeBoundarySetup = true;
      }
      
      if (!isRangeBoundarySetup) {
        return this._reject(`MTF no-zone-at-price`);
      }
    }

    const activeZone = hitZone5m || hitZone1m || hitSweep;

    // ─── Gate 4: AVWAP Confluence ──────────
    const sessionAvwap = avwap?.session?.vwap;
    if (sessionAvwap && spot) {
      const tol = spot * 0.001;
      if (directionIsBull && spot < sessionAvwap - tol) {
        return this._reject(`AVWAP CONFLICT: BUY_CALL < session AVWAP`);
      }
      if (!directionIsBull && spot > sessionAvwap + tol) {
        return this._reject(`AVWAP CONFLICT: BUY_PUT > session AVWAP`);
      }

      // Phase 4: AVWAP slope gate. Side check only proves where price IS;
      // slope proves where the anchor is HEADING. Trade direction must agree
      // with slope direction when slope magnitude is meaningful.
      //   |slopePct| ≥ 0.0001 ≈ 1bp/bar — over 10 bars (50 min on 5m TF) that
      //   is ~10bp = 0.1% drift, well above noise. Below threshold: permissive
      //   (treat as "flat enough — let other gates decide").
      const slopePct = avwap?.session?.slopePct;
      if (typeof slopePct === 'number' && Number.isFinite(slopePct)) {
        const SLOPE_THRESHOLD = 0.0001;
        if (Math.abs(slopePct) >= SLOPE_THRESHOLD) {
          if (directionIsBull && slopePct < 0) {
            return this._reject(`AVWAP SLOPE: BUY_CALL but session AVWAP falling (${(slopePct * 1e4).toFixed(1)}bp/bar)`);
          }
          if (!directionIsBull && slopePct > 0) {
            return this._reject(`AVWAP SLOPE: BUY_PUT but session AVWAP rising (${(slopePct * 1e4).toFixed(1)}bp/bar)`);
          }
        }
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
      structuralSL = directionIsBull ? boundary - atr5 * 0.7 : boundary + atr5 * 0.7;
      reasonStr = `${setup} @ ${boundary?.toFixed(0)} + ${ltf.trigger.type}`;
    } else if (activeZone && activeZone.kind === 'BREAKER') {
      setup = 'BREAKER_RECLAIM';
      level = { price: (activeZone.low + activeZone.high) / 2, label: setup, type: 'breaker-zone' };
      structuralSL = directionIsBull ? activeZone.low - atr5 * 0.5 : activeZone.high + atr5 * 0.5;
      reasonStr = `${setup} (${directionIsBull ? 'BULL' : 'BEAR'}) + ${ltf.trigger.type}`;
    } else if (activeZone && activeZone !== hitSweep) {
      const isFvg = activeZone.kind === 'FVG';
      setup = isFvg ? (is1mRefinement ? 'FVG_REFINED' : 'FVG_ENTRY') : 'OB_TAP';
      level = { price: (activeZone.low + activeZone.high) / 2, label: setup, type: is1mRefinement ? 'ltf-refinement' : 'mtf-zone' };
      structuralSL = directionIsBull ? activeZone.low - atr5 * 0.5 : activeZone.high + atr5 * 0.5;
      reasonStr = `${setup} (${is1mRefinement ? '1m' : '5m'} ${directionIsBull ? 'BULL' : 'BEAR'}) + ${ltf.trigger.type}`;
    } else if (hitSweep) {
      setup = 'LIQUIDITY_SWEEP';
      level = { price: hitSweep.sweptLevel, label: 'Sweep', type: 'sweep' };
      structuralSL = directionIsBull ? hitSweep.sweptLevel - atr5 * 0.7 : hitSweep.sweptLevel + atr5 * 0.7;
      reasonStr = `${setup} of ${hitSweep.sweptLevel.toFixed(0)} + ${ltf.trigger.type}`;
    }

    if (ltf.trigger.invalidation != null) {
      const invDist = Math.abs(spot - ltf.trigger.invalidation);
      const slDist = Math.abs(spot - structuralSL);
      if (invDist >= atr5 * 0.5 && invDist < slDist) structuralSL = ltf.trigger.invalidation;
    }

    structuralSL = clampSL(ltf.trigger.direction, spot, structuralSL, atr5);

    const risk = Math.abs(spot - structuralSL);
    let target = directionIsBull ? spot + risk * 2 : spot - risk * 2;
    if (directionIsBull && htf.nextOpposingHigh) {
      const room = htf.nextOpposingHigh - spot;
      if (room >= risk * 1.5 && htf.nextOpposingHigh < target) target = htf.nextOpposingHigh;
    } else if (!directionIsBull && htf.nextOpposingLow) {
      const room = spot - htf.nextOpposingLow;
      if (room >= risk * 1.5 && htf.nextOpposingLow > target) target = htf.nextOpposingLow;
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
        mtf: { zonesAvailable: zones5m.length, hitZoneType: activeZone?.type || activeZone?.kind, hitSweepType: hitSweep?.type },
        ltf: { trigger: ltf.trigger.type },
        atr5: atr5.toFixed(1),
        confluence: (() => {
          let score = 2;
          if (htf.bias === (directionIsBull ? 'BULL' : 'BEAR')) score++;
          if (activeZone && (activeZone.type === (directionIsBull ? 'OB_BULL' : 'OB_BEAR') || activeZone.kind === 'OB')) score++;
          if (activeZone && activeZone.kind === 'BREAKER') score++;
          if (hitSweep) score++;
          return score;
        })(),
        compositeBonus,
        fiiComposite: compScore !== null
          ? { score: compScore, bias: compositeBand(compScore) }
          : null,
      },
    };
  }

  /**
   * Run detection using pre-clustered Confluence Zones.
   * Spec: Phase 2 — Context Engine + Confluence Detector (§6)
   */
  detectFromConfluence({ view, structure, zones, preMarket }) {
    const { ltf, htf } = structure;
    if (!ltf.trigger) return this._reject('LTF no trigger');
    const directionIsBull = ltf.trigger.direction === 'BUY_CALL';

    const spot = view.m1[view.m1.length - 1].close;
    const dirZones = zones.filter(z =>
      (directionIsBull ? z.direction === 'BULL' : z.direction === 'BEAR')
      && spot >= (z.priceLow - spot * ZONE_TOLERANCE_PCT)
      && spot <= (z.priceHigh + spot * ZONE_TOLERANCE_PCT)
    );
    if (dirZones.length === 0) return this._reject('CONFLUENCE no-zone-at-price');

    const zone = dirZones.sort((a, b) => b.score - a.score
      || (a.priceHigh - a.priceLow) - (b.priceHigh - b.priceLow))[0];

    // --- Institutional Watchdog: Macro Proximity Penalty (scaled to 0-10) ---
    // v5.2: penalize setups heading into macro walls
    let macroPenalty = 0;
    if (preMarket?.macro) {
      const { pdh, pdl, pivot, r1, s1 } = preMarket.macro;
      const buf = spot * 0.001; // ~24pt buffer

      if (directionIsBull) {
        if (spot >= pdh - buf && spot <= pdh + buf) macroPenalty += 3;
        if (spot >= r1 - buf && spot <= r1 + buf) macroPenalty += 2;
      } else {
        if (spot <= pdl + buf && spot >= pdl - buf) macroPenalty += 3;
        if (spot <= s1 + buf && spot >= s1 - buf) macroPenalty += 2;
      }
      
      // Pivot rejection: Institutional money flow often reverses at pivot
      if (Math.abs(spot - pivot) < buf) macroPenalty += 2;
    }

    // --- Institutional Memory: Pattern Similarity Bonus (scaled to match: -3 to +3) ---
    const memoryBonus = preMarket?.memoryBonus || 0;
    const finalScore = zone.score - macroPenalty + memoryBonus;
    if (finalScore < 1.5) {
      return this._reject(`MACRO/MEMORY CONFLICT: score ${zone.score} - penalty ${macroPenalty} + bonus ${memoryBonus} = ${finalScore} < 1.5`);
    }

    const closes = view.m5.map(c => c.close);
    const highs5 = view.m5.map(c => c.high);
    const lows5  = view.m5.map(c => c.low);
    const atr5 = TechnicalIndicators.ATR(highs5, lows5, closes, 14) || spot * 0.001;
    
    const usedStructural = zone.contributors.some(c => c.kind === 'structural');
    let structuralSL = usedStructural
      ? (directionIsBull ? zone.invalidation - atr5 * 0.5 : zone.invalidation + atr5 * 0.5)
      : zone.invalidation;

    if (ltf.trigger.invalidation != null) {
      const invDist = Math.abs(spot - ltf.trigger.invalidation);
      const slDist = Math.abs(spot - structuralSL);
      if (invDist >= atr5 * 0.5 && invDist < slDist) structuralSL = ltf.trigger.invalidation;
    }
    
    structuralSL = clampSL(ltf.trigger.direction, spot, structuralSL, atr5);

    const risk = Math.abs(spot - structuralSL);
    let target = directionIsBull ? spot + risk * 2 : spot - risk * 2;
    
    if (directionIsBull && htf.nextOpposingHigh) {
      const room = htf.nextOpposingHigh - spot;
      if (room >= risk * 1.5 && htf.nextOpposingHigh < target) target = htf.nextOpposingHigh;
    } else if (!directionIsBull && htf.nextOpposingLow) {
      const room = spot - htf.nextOpposingLow;
      if (room >= risk * 1.5 && htf.nextOpposingLow > target) target = htf.nextOpposingLow;
    }

    const reasonStr = `CONFLUENCE score=${zone.score} [${zone.contributors.map(c => c.kind).join(',')}] + ${ltf.trigger.type}`;
    log.info(`✓ ${directionIsBull ? 'BULL' : 'BEAR'} CONFLUENCE @ ${spot.toFixed(0)} | Score: ${zone.score} | SL: ${structuralSL.toFixed(0)} | TGT: ${target.toFixed(0)}`);

    const isBreaker = zone.contributors.some(c => c.kind === 'breaker' || c.type === 'breaker' || c.kind === 'BREAKER');
    const setupType = isBreaker ? 'BREAKER_RECLAIM' : (directionIsBull ? 'CONFLUENCE_BULL' : 'CONFLUENCE_BEAR');

    return {
      setup: setupType,
      direction: ltf.trigger.direction,
      entryPrice: spot,
      stopLoss: structuralSL,
      target,
      level: { price: (zone.priceLow + zone.priceHigh) / 2, label: 'Confluence', type: 'confluence-zone' },
      reason: reasonStr,
      diagnostics: {
        htf: { bias: htf.bias, structure: htf.structure },
        zone: { score: zone.score, low: zone.priceLow, high: zone.priceHigh, contributors: zone.contributors.length },
        ltf: { trigger: ltf.trigger.type },
        atr5: atr5.toFixed(1),
      },
    };
  }
}




export default SetupDetector;
