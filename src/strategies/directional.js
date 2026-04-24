/**
 * Directional Strategy v3.0 — Gate-Based Entry Model
 *
 * Implements the intraday_bot_prompt.md decision pipeline:
 *   Structure → Phase → Level → Bias → Setup → Confirmation → Entry → SL → Mgmt
 *
 * Entry Gate (ALL 3 required):
 *   1. LEVEL — Price is at a mapped key level (PDH/PDL/OR/Zone)
 *   2. STRUCTURE — Structure direction agrees with bias (HH/HL or LH/LL)
 *   3. CONFIRMATION — Setup detected (BREAKOUT/PULLBACK/RANGE_REVERSION/SWEEP)
 *
 * Confluence Scoring (≥3/5 required):
 *   [1] Structure alignment
 *   [2] Bias alignment (structural + futures + FII)
 *   [3] Phase (EXPANSION for breakout, ACCUMULATION for pullback)
 *   [4] PCR supports direction
 *   [5] Existing indicator scoring (VWAP, Supertrend, RSI, Volume)
 *
 * Position Sizing: 1% risk per trade (NOT Kelly)
 *   qty = (capital * 0.01) / (SL_points * lot_value), capped at 2 lots
 *
 * Stop Loss: Structural (where thesis dies), NOT flat percentage
 */

import { createLogger } from '../utils/logger.js';
import SignalGenerator from '../analytics/signals.js';
import TechnicalIndicators from '../analytics/indicators.js';
import PreMarketEngine from '../analytics/pre-market.js';
import { StructureDetector } from '../analytics/structure-detector.js';
import BiasEngine from '../analytics/bias-engine.js';
import SetupDetector from '../analytics/setup-detector.js';
import { getDTE } from '../utils/date-utils.js';
import strategyConfig from '../../config/strategies.json' with { type: 'json' };
import riskConfig from '../../config/risk.json' with { type: 'json' };
import defaultConfig from '../../config/default.json' with { type: 'json' };

const log = createLogger('DirectionalStrategy');
const cfg = strategyConfig.directional;
const risk = riskConfig;

export class DirectionalStrategy {
  constructor(optionsChain, marketData) {
    this.optionsChain = optionsChain;
    this.marketData = marketData;
    this.lastSignal = null;
    this.tradeHistory = [];
    this.capital = Number(process.env.PAPER_CAPITAL || 12000);
    this.lotSize = Number(process.env.NIFTY_LOT_SIZE || defaultConfig.instrument.lotSize);

    // New foundational modules
    this.preMarket = new PreMarketEngine();
    this.structureDetector = new StructureDetector();
    this.biasEngine = new BiasEngine();
    this.setupDetector = new SetupDetector();
  }

  /**
   * Evaluate the market using the gate-based decision pipeline.
   *
   * @param {Array} candles - recent 5-min OHLCV candles
   * @param {object} [regime] - from the existing regime detector (used for PCR, FII, etc.)
   * @returns {object|null} trade recommendation
   */
  async evaluate(candles, regime = null) {
    const vix = this.marketData.data.indiaVIX;
    const spot = this.marketData.data.niftySpot;

    if (!candles || candles.length < 50 || !spot) {
      return null;
    }

    // ═══════════════════════════════════════════════════════════════
    //  STEP 1: PRE-MARKET ENGINE (Module 1)
    // ═══════════════════════════════════════════════════════════════

    // Build futures data for bias engine
    let futuresData = null;
    const futRaw = this.marketData.data.niftyFutures;
    if (futRaw && futRaw.ltp && futRaw.prevClose) {
      futuresData = BiasEngine.classifyFuturesOI(
        futRaw.ltp, futRaw.prevClose,
        futRaw.oi, futRaw.prevOI,
        spot
      );
    }

    const preMarketCtx = this.preMarket.build({
      candles5m: candles,
      spot,
      vix,
      pcr: regime?.pcr || this.optionsChain.getPCR(),
      maxPain: regime?.maxPain || this.optionsChain.getMaxPain(),
      fiiBias: regime?.fiiBias || null,
      futuresData,
    });

    // ═══════════════════════════════════════════════════════════════
    //  STEP 2: STRUCTURE DETECTION (Module 2) — 15min via resampling
    // ═══════════════════════════════════════════════════════════════

    const structureResult = this.structureDetector.analyze(candles);
    const { structure, phase, lastSwingHigh, lastSwingLow, fibonacci } = structureResult;

    // ═══════════════════════════════════════════════════════════════
    //  STEP 3: BIAS ENGINE (Module 3)
    // ═══════════════════════════════════════════════════════════════

    const biasResult = this.biasEngine.compute({
      spot,
      preMarket: preMarketCtx,
      structure,
      futuresData,
      fiiBias: regime?.fiiBias,
    });

    // Hard stop: NO_TRADE or NEUTRAL bias = stand aside
    if (biasResult.bias === 'NO_TRADE') {
      log.info(`⛔ BIAS: NO_TRADE — ${biasResult.reasons.join('; ')}`);
      this.lastSignal = { direction: 'NEUTRAL', score: 0, reason: 'Bias: NO_TRADE', bias: biasResult };
      return null;
    }

    if (biasResult.bias === 'NEUTRAL') {
      log.debug(`BIAS: NEUTRAL — waiting for directional setup`);
      this.lastSignal = { direction: 'NEUTRAL', score: 0, reason: 'Bias: NEUTRAL', bias: biasResult };
      return null;
    }

    // ═══════════════════════════════════════════════════════════════
    //  STEP 4: SETUP DETECTION (Module 4) + Liquidity Trap (Module 5)
    // ═══════════════════════════════════════════════════════════════

    const setupResult = this.setupDetector.detect({
      candles5m: candles,
      structure,
      bias: biasResult.bias,
      fibonacci,
      zones: preMarketCtx.zones,
      lastSwingHigh,
      lastSwingLow,
      preMarket: preMarketCtx,
    });

    // No valid setup = no trade
    if (!setupResult || !setupResult.setup) {
      const reason = setupResult?.reason || 'No valid setup detected';
      log.debug(`No setup: ${reason} | Bias: ${biasResult.bias} | Structure: ${structure}`);
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `No setup (${reason})`,
        bias: biasResult,
        structure: structureResult,
        diagnostics: setupResult?.diagnostics,
      };
      return null;
    }

    // ═══════════════════════════════════════════════════════════════
    //  STEP 5: ENTRY GATE (Module 6) — ALL 3 REQUIRED
    // ═══════════════════════════════════════════════════════════════

    const gate = this._evaluateGate(spot, preMarketCtx, structure, biasResult, setupResult);

    if (!gate.passed) {
      log.info(`🚫 GATE REJECTED: ${gate.failedGates.join(', ')} | Setup: ${setupResult.setup}`);
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `Gate failed: ${gate.failedGates.join(', ')}`,
        gate,
        setup: setupResult,
        bias: biasResult,
        diagnostics: setupResult.diagnostics,
      };
      return null;
    }

    // ═══════════════════════════════════════════════════════════════
    //  STEP 6: CONFLUENCE SCORING (≥3/5 required)
    // ═══════════════════════════════════════════════════════════════

    // Run existing indicator scoring as a confirmation/refinement layer
    const candles75 = TechnicalIndicators.resample(candles, 15);
    const signalContext = {
      pcr: regime?.pcr,
      fiiBias: regime?.fiiBias,
      regime: regime?.regime,
      ivRank: this.marketData.data.ivRank || 0,
      niftyFutures: this.marketData.data.niftyFutures,
      threshold: cfg.entryRules.minSignalScore,
      candles75,
      maxVwapDist: 0.4,
      atmBuildup: this.optionsChain.chain.get(Math.round(spot / 50) * 50),
    };
    const indicatorSignal = SignalGenerator.generate(candles, vix, signalContext);
    this.lastSignal = {
      ...indicatorSignal,
      bias: biasResult,
      structure: structureResult,
      setup: setupResult,
      gate,
      diagnostics: setupResult.diagnostics,
    };

    const confluence = this._scoreConfluence(biasResult, structureResult, phase, preMarketCtx, indicatorSignal);

    if (confluence.score < 3) {
      log.info(`📉 Confluence too low: ${confluence.score}/5 — ${confluence.details.join(', ')}`);
      return null;
    }

    log.info(`✅ CONFLUENCE: ${confluence.score}/5 — ${confluence.details.join(', ')}`);

    // ═══════════════════════════════════════════════════════════════
    //  STEP 7: STRIKE SELECTION + STRUCTURAL SL + 1% SIZING
    // ═══════════════════════════════════════════════════════════════

    const optionType = setupResult.direction === 'BUY_CALL' ? 'CE' : 'PE';

    // DTE filter: skip if too close to expiry
    const expiry = this.optionsChain.currentExpiry;
    if (expiry) {
      const dte = getDTE(expiry);
      const minDte = cfg.strikeSelection.preferredDTE?.min ?? 0;
      if (dte < minDte) {
        log.info(`DTE too low: ${dte.toFixed(1)} < ${minDte}`);
        return null;
      }
    }

    // Select ITM strike for high delta (institutional approach)
    let selectedStrike = this.optionsChain.selectStrike(optionType, { ...cfg.strikeSelection, mode: 'ITM' });
    let sizing = selectedStrike ? this._calculatePositionSize(selectedStrike.price, setupResult.stopLoss, spot) : null;

    // Fallback: adaptive OTM search if ITM is unaffordable
    const MIN_DELTA = 0.30;
    if (selectedStrike && (!sizing || sizing.lots <= 0 || Math.abs(selectedStrike.delta) < MIN_DELTA)) {
      log.info(`ITM strike unaffordable/low-delta. Hunting OTM alternatives...`);
      for (let offset = 1; offset <= 10; offset++) {
        const candidate = this.optionsChain.selectStrike(optionType, { ...cfg.strikeSelection, mode: 'OTM', otmOffset: offset });
        if (!candidate || Math.abs(candidate.delta) < MIN_DELTA) continue;

        const candidateSizing = this._calculatePositionSize(candidate.price, setupResult.stopLoss, spot);
        if (candidateSizing && candidateSizing.lots > 0) {
          selectedStrike = candidate;
          sizing = candidateSizing;
          log.info(`Adaptive Hunt: Found ${selectedStrike.symbol} @ ₹${selectedStrike.price} (Delta: ${selectedStrike.delta})`);
          break;
        }
      }
    }

    if (!selectedStrike || !sizing || sizing.lots <= 0) {
      log.info(`No affordable strikes with delta ≥ ${MIN_DELTA}`);
      return null;
    }

    // ═══════════════════════════════════════════════════════════════
    //  STEP 8: BUILD TRADE RECOMMENDATION
    // ═══════════════════════════════════════════════════════════════

    const lotSize = this.optionsChain.currentLotSize;
    const lots = sizing.lots;

    // Structural Stop Loss (converted to premium via delta)
    const slIndexPoints = Math.abs(spot - setupResult.stopLoss);
    const premiumSL = Math.max(1, +(selectedStrike.price - slIndexPoints * Math.abs(selectedStrike.delta)).toFixed(2));

    // Target: 2x risk (defined by SL distance)
    const premiumRisk = selectedStrike.price - premiumSL;
    const premiumTarget = +(selectedStrike.price + premiumRisk * 2).toFixed(2);

    const trade = {
      action: 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      totalCost: selectedStrike.price * lots * lotSize,
      capitalRiskPct: sizing.capitalRiskPct,

      // STRUCTURAL exit levels (not flat %)
      stopLoss: premiumSL,
      stopLossIndex: setupResult.stopLoss, // The actual index level where thesis dies
      target: premiumTarget,
      trailingStop: cfg.exitRules.trailingStopPct,
      trailingActivationPct: cfg.exitRules.trailingActivationPct,

      // Greeks
      iv: selectedStrike.iv,
      delta: selectedStrike.delta,
      theta: selectedStrike.theta,
      gamma: selectedStrike.gamma,
      vega: selectedStrike.vega,

      // Decision pipeline context
      signal: {
        direction: setupResult.direction,
        score: confluence.score,
        confidence: biasResult.confidence,
        confirmations: confluence.score,
        setup: setupResult.setup,
        setupReason: setupResult.reason,
        indicators: indicatorSignal.indicators,
        signals: indicatorSignal.signals,
        reason: `${setupResult.setup} @ ${setupResult.level?.label || 'level'} | Bias: ${biasResult.bias} | Phase: ${phase}`,
      },

      // Pipeline metadata
      bias: biasResult.bias,
      biasConfidence: biasResult.confidence,
      structure,
      phase,
      setupType: setupResult.setup,
      gate: gate,
      confluence: confluence,

      // Market context
      spot,
      vix,
      pcr: preMarketCtx.pcr,
      pdh: preMarketCtx.pdh,
      pdl: preMarketCtx.pdl,
      futuresBasis: futuresData?.basis,
      dte: expiry ? getDTE(expiry).toFixed(1) : null,
      timestamp: new Date().toISOString(),
    };

    log.info(`🎯 TRADE RECOMMENDATION:`, {
      setup: `${trade.setupType} (${trade.bias})`,
      symbol: trade.symbol,
      premium: `₹${trade.premium}`,
      lots: trade.lots,
      cost: `₹${trade.totalCost}`,
      SL: `₹${trade.stopLoss} (Index: ${setupResult.stopLoss.toFixed(0)})`,
      target: `₹${trade.target}`,
      confluence: `${confluence.score}/5`,
      riskPct: `${trade.capitalRiskPct.toFixed(2)}%`,
    });

    return trade;
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  ENTRY GATE — ALL 3 MUST PASS
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Gate check: Level + Structure + Confirmation all required.
   */
  _evaluateGate(spot, preMarket, structure, biasResult, setupResult) {
    const gates = {};
    const failedGates = [];

    // Gate 1: LEVEL — price is at or near a key mapped level
    const nearestZone = this.preMarket.getNearestZone(spot, 0.20); // 0.20% tolerance
    gates.level = nearestZone?.atLevel || false;
    if (!gates.level) {
      // Exception: SWEEP_REVERSAL setups create their own level
      if (setupResult.setup === 'SWEEP_REVERSAL') {
        gates.level = true;
      } else {
        failedGates.push(`LEVEL (nearest: ${nearestZone?.zone?.label || 'none'} at ${nearestZone?.distancePct?.toFixed(2)}%)`);
      }
    }

    // Gate 2: STRUCTURE — structure agrees with trade direction
    const directionIsBullish = setupResult.direction === 'BUY_CALL';
    if (setupResult.setup === 'RANGE_REVERSION') {
      // Range reversion requires RANGE structure
      gates.structure = structure === 'RANGE';
      if (!gates.structure) failedGates.push(`STRUCTURE (need RANGE, got ${structure})`);
    } else {
      // Trend setups require matching structure (or UNDEFINED for breakouts)
      const structureOk =
        (directionIsBullish && (structure === 'TREND_UP' || structure === 'UNDEFINED')) ||
        (!directionIsBullish && (structure === 'TREND_DOWN' || structure === 'UNDEFINED'));
      gates.structure = structureOk;
      if (!gates.structure) failedGates.push(`STRUCTURE (${directionIsBullish ? 'need UP' : 'need DOWN'}, got ${structure})`);
    }

    // Gate 3: CONFIRMATION — a valid setup has been detected
    gates.confirmation = setupResult.setup != null;
    if (!gates.confirmation) failedGates.push('CONFIRMATION (no valid setup)');

    const passed = gates.level && gates.structure && gates.confirmation;

    return { passed, gates, failedGates };
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  CONFLUENCE SCORING — ≥3/5 required
  // ═══════════════════════════════════════════════════════════════════════

  _scoreConfluence(biasResult, structureResult, phase, preMarket, indicatorSignal) {
    let score = 0;
    const details = [];

    // [1] Structure alignment (from StructureDetector)
    if (structureResult.structure === 'TREND_UP' || structureResult.structure === 'TREND_DOWN') {
      score++;
      details.push(`Structure: ${structureResult.structure}`);
    }

    // [2] Bias alignment (all 3 sources agreeing)
    if (biasResult.confidence >= 60) {
      score++;
      details.push(`Bias: ${biasResult.bias} (${biasResult.confidence}%)`);
    }

    // [3] Phase supports the setup type
    // EXPANSION for breakout, ACCUMULATION for pullback
    if (phase === 'EXPANSION' || phase === 'ACCUMULATION') {
      score++;
      details.push(`Phase: ${phase}`);
    }

    // [4] PCR supports direction
    const pcr = preMarket.pcr;
    if (pcr) {
      const dirBullish = biasResult.bias === 'BULLISH';
      const pcrSupports = (dirBullish && pcr > 1.0) || (!dirBullish && pcr < 0.8);
      if (pcrSupports) {
        score++;
        details.push(`PCR: ${pcr.toFixed(2)} (supports ${biasResult.bias})`);
      }
    }

    // [5] Existing indicator scoring (VWAP, Supertrend, RSI, Volume) as bonus
    if (indicatorSignal.score >= 4) {
      score++;
      details.push(`Indicators: ${indicatorSignal.score}/10`);
    }

    return { score, details };
  }

  // ═══════════════════════════════════════════════════════════════════════
  //  1% RISK POSITION SIZING (replaces Kelly)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Calculate position size using fixed 1% risk per trade.
   *
   * Formula: qty = (capital * 0.01) / (SL_distance_in_index_points * delta * lotSize_value)
   * Capped at maxLotsPerTrade (default: 2).
   *
   * @param {number} premium    — option premium per unit
   * @param {number} slIndex    — structural SL as index level (e.g. 24150)
   * @param {number} spot       — current spot price
   * @returns {{ lots: number, capitalRiskPct: number }}
   */
  _calculatePositionSize(premium, slIndex, spot) {
    const capital = this.capital;

    // Risk budget = 1% of capital
    const riskBudget = capital * 0.01;

    // SL distance in index points
    const slDistance = Math.abs(spot - slIndex);
    if (slDistance <= 0) {
      log.warn('SL distance is 0 — cannot size position');
      return { lots: 0, capitalRiskPct: 0 };
    }

    // Risk per lot = SL_distance * premium_movement_per_point * lotSize
    // For simplicity, use the premium-based SL: if SL = premium * (1 - SL%),
    // then risk_per_lot ≈ SL_distance * delta * lotSize
    // But delta may be inaccurate for far OTM, so also cap by premium cost
    const costPerLot = premium * this.lotSize;
    const premiumRiskPerLot = slDistance * 0.5 * this.lotSize; // Conservative: assume delta ~0.5

    // Use the smaller of the two estimates (conservative)
    const riskPerLot = Math.min(premiumRiskPerLot, costPerLot);
    if (riskPerLot <= 0) return { lots: 0, capitalRiskPct: 0 };

    const maxLotsByRisk = Math.floor(riskBudget / riskPerLot);
    const maxLotsByCost = Math.floor(capital * 0.90 / costPerLot); // Don't exceed 90% capital
    const configMaxLots = risk.positionLimits.maxLotsPerTrade;

    let lots = Math.min(maxLotsByRisk, maxLotsByCost, configMaxLots);

    // Minimum 1 lot if affordable
    if (lots <= 0 && costPerLot <= capital * 0.90) {
      lots = 1;
      log.info(`1% risk budget (₹${riskBudget.toFixed(0)}) < lot risk (₹${riskPerLot.toFixed(0)}), allowing 1 lot with elevated risk`);
    }

    if (lots <= 0) {
      log.info(`Cannot afford even 1 lot (₹${costPerLot.toFixed(0)} > 90% of ₹${capital.toFixed(0)})`);
      return { lots: 0, capitalRiskPct: 0 };
    }

    const capitalRiskPct = (lots * riskPerLot) / capital * 100;

    log.debug('Position sizing (1% risk model)', {
      riskBudget: `₹${riskBudget.toFixed(0)}`,
      slDistance: `${slDistance.toFixed(1)} pts`,
      riskPerLot: `₹${riskPerLot.toFixed(0)}`,
      costPerLot: `₹${costPerLot.toFixed(0)}`,
      lots,
      capitalRiskPct: `${capitalRiskPct.toFixed(2)}%`,
    });

    return { lots, capitalRiskPct };
  }

  /** Record a completed trade for analysis */
  recordTrade(trade) {
    this.tradeHistory.push(trade);
  }

  /** Keep sizing aligned with current account state */
  setCapital(capital) {
    if (Number.isFinite(capital) && capital > 0) {
      this.capital = capital;
    }
  }

  /** Get the last generated signal */
  getLastSignal() {
    return this.lastSignal;
  }
}

export default DirectionalStrategy;
