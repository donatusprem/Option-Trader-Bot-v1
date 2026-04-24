/**
 * Bias Engine (Module 3)
 *
 * Determines directional bias by synthesizing THREE institutional signals:
 *
 *   1. STRUCTURAL BIAS  — Price vs PDH/PDL/Opening Range + Structure direction
 *   2. FUTURES BIAS     — Nifty Futures basis (premium/discount) + OI buildup
 *   3. OVERNIGHT BIAS   — FII net flow direction
 *
 * Decision Model:
 *   price > PDH  AND structure == TREND_UP   → BULLISH
 *   price < PDL  AND structure == TREND_DOWN → BEARISH
 *   OR_Low < price < OR_High                → NEUTRAL (no directional trade)
 *   Conflicting signals                     → NO_TRADE
 *
 * Futures acts as tiebreaker when structural bias is ambiguous,
 * and as conviction booster when aligned.
 */

import { createLogger } from '../utils/logger.js';

const log = createLogger('BiasEngine');

export class BiasEngine {
  constructor() {
    this.lastBias = null;
  }

  /**
   * Compute directional bias.
   *
   * @param {object} params
   * @param {number} params.spot           — Current Nifty spot price
   * @param {object} params.preMarket      — PreMarketEngine context { pdh, pdl, or_high, or_low, ... }
   * @param {string} params.structure      — From StructureDetector: TREND_UP | TREND_DOWN | RANGE | UNDEFINED
   * @param {object} [params.futuresData]  — { basis, oiBuildup, futuresPrice, futuresOI, prevFuturesPrice, prevFuturesOI }
   * @param {object} [params.fiiBias]      — { sentiment, netFlow }
   * @returns {{ bias: string, confidence: number, reasons: string[], structural: string, futures: string, overnight: string }}
   */
  compute({ spot, preMarket, structure, futuresData, fiiBias }) {
    if (!spot || !preMarket) {
      return { bias: 'UNDEFINED', confidence: 0, reasons: ['No data available'] };
    }

    const reasons = [];
    let bullishVotes = 0;
    let bearishVotes = 0;

    // ─── 1. STRUCTURAL BIAS (Primary — highest weight) ──────────────

    let structuralBias = 'NEUTRAL';

    const { pdh, pdl, or_high, or_low } = preMarket;

    // Inside Opening Range = no directional trade
    if (or_high && or_low && spot > or_low && spot < or_high) {
      structuralBias = 'NEUTRAL';
      reasons.push(`Inside OR (${or_low.toFixed(0)}–${or_high.toFixed(0)}) → NEUTRAL`);
    }
    // Above PDH with uptrend structure
    else if (pdh && spot > pdh && (structure === 'TREND_UP' || structure === 'UNDEFINED')) {
      structuralBias = 'BULLISH';
      bullishVotes += 2;
      reasons.push(`Price ${spot.toFixed(0)} > PDH ${pdh.toFixed(0)} + Structure ${structure}`);
    }
    // Below PDL with downtrend structure
    else if (pdl && spot < pdl && (structure === 'TREND_DOWN' || structure === 'UNDEFINED')) {
      structuralBias = 'BEARISH';
      bearishVotes += 2;
      reasons.push(`Price ${spot.toFixed(0)} < PDL ${pdl.toFixed(0)} + Structure ${structure}`);
    }
    // Above OR high (breakout above opening range)
    else if (or_high && spot > or_high && structure !== 'TREND_DOWN') {
      structuralBias = 'BULLISH';
      bullishVotes += 1;
      reasons.push(`Price above OR_High ${or_high.toFixed(0)}`);
    }
    // Below OR low (breakdown below opening range)
    else if (or_low && spot < or_low && structure !== 'TREND_UP') {
      structuralBias = 'BEARISH';
      bearishVotes += 1;
      reasons.push(`Price below OR_Low ${or_low.toFixed(0)}`);
    }
    // Structure gives direction but price hasn't broken levels
    else if (structure === 'TREND_UP') {
      structuralBias = 'BULLISH';
      bullishVotes += 1;
      reasons.push(`Structure ${structure} (price between levels)`);
    }
    else if (structure === 'TREND_DOWN') {
      structuralBias = 'BEARISH';
      bearishVotes += 1;
      reasons.push(`Structure ${structure} (price between levels)`);
    }
    else {
      structuralBias = 'NEUTRAL';
      reasons.push(`No clear structural direction (${structure})`);
    }

    // ─── 2. FUTURES BIAS (Live institutional positioning) ────────────

    let futuresBias = 'NEUTRAL';

    if (futuresData && futuresData.basis !== undefined) {
      const { basis, oiBuildup } = futuresData;

      if (oiBuildup === 'LONG_BUILDUP') {
        futuresBias = 'BULLISH';
        bullishVotes += 1;
        reasons.push(`Futures: Long Buildup (basis: ${basis > 0 ? '+' : ''}${basis.toFixed(1)})`);
      } else if (oiBuildup === 'SHORT_BUILDUP') {
        futuresBias = 'BEARISH';
        bearishVotes += 1;
        reasons.push(`Futures: Short Buildup (basis: ${basis > 0 ? '+' : ''}${basis.toFixed(1)})`);
      } else if (oiBuildup === 'SHORT_COVERING') {
        futuresBias = 'BULLISH'; // Weak bullish
        bullishVotes += 0.5;
        reasons.push(`Futures: Short Covering (weak bullish)`);
      } else if (oiBuildup === 'LONG_UNWINDING') {
        futuresBias = 'BEARISH'; // Weak bearish
        bearishVotes += 0.5;
        reasons.push(`Futures: Long Unwinding (weak bearish)`);
      }

      // Basis premium/discount as additional signal
      if (basis > 30) {
        bullishVotes += 1.0; // Strong premium = aggressive buying
        reasons.push(`Futures at heavy premium (+${basis.toFixed(1)} pts)`);
      } else if (basis > 15) {
        bullishVotes += 0.5;
        reasons.push(`Futures at premium (+${basis.toFixed(1)} pts)`);
      } else if (basis < -30) {
        bearishVotes += 1.0; // Strong discount = aggressive selling
        reasons.push(`Futures at heavy discount (${basis.toFixed(1)} pts)`);
      } else if (basis < -15) {
        bearishVotes += 0.5;
        reasons.push(`Futures at discount (${basis.toFixed(1)} pts)`);
      }
    }

    // ─── 3. OVERNIGHT BIAS (FII net flow) ────────────────────────────

    let overnightBias = 'NEUTRAL';

    if (fiiBias?.sentiment) {
      if (fiiBias.sentiment.includes('Bullish')) {
        overnightBias = 'BULLISH';
        bullishVotes += 1.0; // Increased FII weight to 1.0
        reasons.push(`FII Sentiment: ${fiiBias.sentiment}`);
      } else if (fiiBias.sentiment.includes('Bearish')) {
        overnightBias = 'BEARISH';
        bearishVotes += 1.0;
        reasons.push(`FII Sentiment: ${fiiBias.sentiment}`);
      }
    }

    // ─── 4. INSTITUTIONAL SYNERGY ────────────────────────────────────
    
    let synergy = 1.0;
    const isBullSynergy = structuralBias === 'BULLISH' && futuresBias === 'BULLISH' && overnightBias === 'BULLISH';
    const isBearSynergy = structuralBias === 'BEARISH' && futuresBias === 'BEARISH' && overnightBias === 'BEARISH';
    
    if (isBullSynergy) {
      synergy = 1.5; // Multiplier for confidence
      bullishVotes += 1.0; 
      reasons.push("🚀 INSTITUTIONAL SYNERGY (Structure + Futures + FII aligned)");
    } else if (isBearSynergy) {
      synergy = 1.5;
      bearishVotes += 1.0;
      reasons.push("💀 INSTITUTIONAL SYNERGY (Structure + Futures + FII aligned)");
    }

    // ─── FINAL DECISION ──────────────────────────────────────────────

    let bias;
    let confidence;

    // If structural bias is NEUTRAL (inside OR), that's the final answer
    if (structuralBias === 'NEUTRAL') {
      bias = 'NEUTRAL';
      confidence = 80;
    }
    // Clear directional agreement
    else if (bullishVotes > bearishVotes && bullishVotes >= 1.5) {
      bias = 'BULLISH';
      confidence = Math.min(95, (40 + bullishVotes * 15) * synergy);
    }
    else if (bearishVotes > bullishVotes && bearishVotes >= 1.5) {
      bias = 'BEARISH';
      confidence = Math.min(95, (40 + bearishVotes * 15) * synergy);
    }
    // Conflicting signals → NO_TRADE
    else if (bullishVotes > 0 && bearishVotes > 0 && Math.abs(bullishVotes - bearishVotes) < 1) {
      bias = 'NO_TRADE';
      confidence = 90;
      reasons.push(`CONFLICTING: Bull(${bullishVotes}) vs Bear(${bearishVotes}) — standing aside`);
    }
    // Weak signal but no conflict
    else if (bullishVotes > bearishVotes) {
      bias = 'BULLISH';
      confidence = 30 + bullishVotes * 10;
    }
    else if (bearishVotes > bullishVotes) {
      bias = 'BEARISH';
      confidence = 30 + bearishVotes * 10;
    }
    else {
      bias = 'NEUTRAL';
      confidence = 20;
      reasons.push('No conviction from any signal source');
    }

    if (bias !== this.lastBias) {
      log.info(`Bias: ${this.lastBias || 'INIT'} → ${bias} (${confidence.toFixed(0)}%) | Votes: Bull=${bullishVotes} Bear=${bearishVotes}`);
      this.lastBias = bias;
    }

    return {
      bias,
      confidence: +confidence.toFixed(0),
      reasons,
      structural: structuralBias,
      futures: futuresBias,
      overnight: overnightBias,
      votes: { bullish: bullishVotes, bearish: bearishVotes },
    };
  }

  /**
   * Classify Nifty Futures OI buildup from price and OI changes.
   *
   * @param {number} futuresPrice    — current futures LTP
   * @param {number} prevFuturesPrice — previous close or last LTP
   * @param {number} futuresOI       — current open interest
   * @param {number} prevFuturesOI   — previous OI
   * @returns {{ basis: number, oiBuildup: string, oiChange: number, priceChange: number }}
   */
  static classifyFuturesOI(futuresPrice, prevFuturesPrice, futuresOI, prevFuturesOI, spotPrice) {
    const priceChange = futuresPrice - prevFuturesPrice;
    const oiChange    = futuresOI - prevFuturesOI;
    const basis       = futuresPrice - spotPrice;

    let oiBuildup;
    if (priceChange > 0 && oiChange > 0)       oiBuildup = 'LONG_BUILDUP';    // Strong bullish
    else if (priceChange < 0 && oiChange > 0)  oiBuildup = 'SHORT_BUILDUP';   // Strong bearish
    else if (priceChange > 0 && oiChange < 0)  oiBuildup = 'SHORT_COVERING';  // Weak bullish
    else if (priceChange < 0 && oiChange < 0)  oiBuildup = 'LONG_UNWINDING';  // Weak bearish
    else                                        oiBuildup = 'NEUTRAL';

    return { basis, oiBuildup, oiChange, priceChange };
  }
}

export default BiasEngine;
