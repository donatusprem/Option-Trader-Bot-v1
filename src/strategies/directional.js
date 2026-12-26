/**
 * Directional Strategy v4 — Layered SMC Multi-Timeframe Pipeline.
 *
 *   15m HTF  → bias direction (BULL / BEAR / NONE)
 *    5m MTF  → institutional zone (FVG / OB) aligned with HTF, or fresh liquidity sweep
 *    1m LTF  → confirmed entry trigger (engulf / pin / micro-BoS)
 *
 * All three layers must agree. The setup-detector enforces this internally —
 * no separate "gate" pass and no confluence-vote stack here. If a trade prints,
 * it has institutional structure on every timeframe.
 *
 * Stop loss: anchored to the MTF zone that produced the trade (zone opposite
 * edge for FVG/OB, swept level + buffer for sweeps).
 *
 * Position sizing: 1% capital risk per trade with a 1-lot fallback so a ₹12k
 * account can still trade. Strike selection defaults to OTM2 — to be revisited
 * once capital scales.
 */

import { createLogger } from '../utils/logger.js';
import institutionalMemory from '../services/institutional-memory.js';
import PreMarketEngine from '../analytics/pre-market.js';
import { StructureDetector } from '../analytics/structure-detector.js';
import SetupDetector from '../analytics/setup-detector.js';
import { compositeBand } from '../analytics/proba-features.js';

// Phase 3: pack a fii object's compositeScore (set by backtest macro injection
// or live feature bundle) into the shape setup-detector consumes. Exported
// so tests can pin the chain without instantiating the full strategy.
export function _fiiCompositeFromFii(fii) {
  if (!fii || typeof fii.compositeScore !== 'number') return null;
  return { score: fii.compositeScore, bias: compositeBand(fii.compositeScore) };
}
import RegimeDetectorV2 from '../analytics/regime-detector-v2.js';
import { buildTimeframeView } from '../analytics/timeframe.js';
import { getDTE } from '../utils/date-utils.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { evaluateVWAPCross } from '../analytics/vwap-signal.js';
import { SMCEngine } from '../indicators/smc.js';
import { TechnicalIndicators as Indicators } from '../analytics/indicators.js';
import { ContextEngine } from '../analytics/context-engine.js';
import MetaFilter from '../analytics/meta-filter.js';
import { ProbabilityEngine } from '../analytics/probability-engine.js';
import { evaluateTrendContinuation, atrFromTail } from '../analytics/momentum-setups.js';
import strategyConfig from '../../config/strategies.json' with { type: 'json' };
import riskConfig from '../../config/risk.json' with { type: 'json' };
import defaultConfig from '../../config/default.json' with { type: 'json' };

// Regime gate: directional buying only fires in trending/breakout regimes.
// RANGEBOUND, HIGH_VOLATILE, UNKNOWN → skip (chop kills directional scalps).
// BREAKOUT included: direction-agnostic — the structural setup decides CE/PE.
const TRENDING_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);

const log = createLogger('DirectionalStrategy');
const cfg = strategyConfig.directional;
const risk = riskConfig;

/**
 * Phase 6.0 WS2: derive defensive sizing multipliers from current risk state.
 * - Streak: scale down after consecutive losses (memory: drawdown awareness).
 * - Proximity: scale down as we approach the daily loss circuit breaker.
 *
 * Both default to 1.0 when no riskState is provided (back-compat).
 */
export function _riskStateMultipliers(riskState) {
  if (!riskState) return { streakMultiplier: 1.0, proximityMultiplier: 1.0 };
  const cfgSizing = defaultConfig.sizing || {};
  const streakTable = cfgSizing.streakMultipliers || [1.0, 1.0, 0.7, 0.5, 0.3];

  const losses = Math.max(0, riskState.consecutiveLosses ?? 0);
  const idx = Math.min(losses, streakTable.length - 1);
  const streakMultiplier = streakTable[idx];

  let proximityMultiplier = 1.0;
  const dailyLossPct = riskState.dailyLossPct ?? 0;
  const maxDaily = riskState.maxDailyLossPct ?? 5;
  if (maxDaily > 0) {
    const ratio = dailyLossPct / maxDaily;
    const halfAt = cfgSizing.lossProximityHalfAt ?? 0.5;
    const quarterAt = cfgSizing.lossProximityQuarterAt ?? 0.8;
    if (ratio >= quarterAt) proximityMultiplier = 0.25;
    else if (ratio >= halfAt) proximityMultiplier = 0.5;
  }
  return { streakMultiplier, proximityMultiplier };
}

export class DirectionalStrategy {
  constructor(optionsChain, marketData, customConfig = null) {
    this.optionsChain = optionsChain;
    this.marketData = marketData;
    this.lastSignal = null;
    this.tradeHistory = [];
    this.capital = Number(process.env.PAPER_CAPITAL || 12000);
    this.lotSize = Number(process.env.NIFTY_LOT_SIZE || defaultConfig.instrument.lotSize);
    this.cfg = customConfig || cfg;

    this.preMarket = new PreMarketEngine();
    this.structureDetector = new StructureDetector();
    this.setupDetector = new SetupDetector();
    // Regime detection is delegated to the orchestrator (regimeDetectorV2).
    // For backtest fallback, a lightweight internal detect is done via the passed-in regime object.
    this._regimeDetectorFallback = new RegimeDetectorV2();
    this.volumeProfile = marketData?.volumeProfile;
    
    // New LTF Engines
    const smcConfig = this.cfg.indicators?.smc || { swingLength: 1, fvgMinSize: 5, atrPeriod: 14 };
    this.smcEngine = new SMCEngine(smcConfig);

    // Context Engine
    this.contextEngine = new ContextEngine();

    // XGBoost Meta-Filter (Phase 4)
    this.metaFilter = new MetaFilter({
      enabled: this.cfg.metaFilter?.enabled ?? true,
      minScore: this.cfg.metaFilter?.minScore ?? 0.5,
    });

    // Structured Discretion: Probability Engine for confidence-weighted entry
    this.probabilityEngine = new ProbabilityEngine();
  }

  /**
   * SIMPLE STRATEGY: Supertrend-only trend following
   * 
   * Rule: Hold CE when ST=UP, PE when ST=DOWN. Exit on trend flip.
   * Parameters: cfg.indicators.supertrend {period, multiplier} on 5-minute candles
   *             (fallback 7, 2.5 when config absent). Wired from optimized-params.json.
   * 
   * This replaces complex SMC with simple trend following.
   */
  _generateSimpleSignal(view, referenceTs, vix = null) {
    const m5 = view.m5;
    if (!m5 || m5.length < 60) {
      return null;
    }

    const highs = m5.map(c => c.high);
    const lows = m5.map(c => c.low);
    const closes = m5.map(c => c.close);

    // Step 2 — regime-adaptive Supertrend: pick (period, multiplier) by condition.
    const regimeKey = this._classifySimpleRegime(view, vix);
    const { period: stPeriod, multiplier: stMult } = this._selectSupertrendParams(regimeKey);
    const stTag = `ST(${stPeriod},${stMult})/${regimeKey}`;
    const st = Indicators.Supertrend(highs, lows, closes, stPeriod, stMult);
    if (!st) return null;

    const currentTrend = st.trend;
    if (st.flipped) {
      this._lastSimpleSignal = {
        direction: currentTrend === 'UP' ? 'BUY_CALL' : 'BUY_PUT',
        trend: currentTrend,
      };
      return {
        direction: this._lastSimpleSignal.direction,
        trend: currentTrend,
        regime: regimeKey,
        score: 3,
        reason: `Simple ${stTag} flip to ${currentTrend}`,
        setup: 'SUPERTREND_ONLY',
        stopLoss: currentTrend === 'UP' ? st.lowerBand : st.upperBand,
      };
    }

    // Step 3: arm on already-established trend. If we started flat into an existing
    // trend (booted mid-trend, no intraday flip witnessed yet), seed _lastSimpleSignal
    // from the current ST state so the pullback re-entry below can fire. This captures
    // days already trending at the open instead of sitting out until the next flip.
    // Pullback-gated (not immediate) → enters on a dip to the band, never chases.
    if (!this._lastSimpleSignal && (currentTrend === 'UP' || currentTrend === 'DOWN')) {
      this._lastSimpleSignal = {
        direction: currentTrend === 'UP' ? 'BUY_CALL' : 'BUY_PUT',
        trend: currentTrend,
        seeded: true,
      };
    }

    if (this._lastSimpleSignal) {
      const prev = this._lastSimpleSignal;
      const sameDirection = (prev.trend === currentTrend);
      const bandReached = currentTrend === 'UP'
        ? (m5[m5.length - 1].low <= st.lowerBand * 1.002)
        : (m5[m5.length - 1].high >= st.upperBand * 0.998);
      if (sameDirection && bandReached) {
        return {
          direction: prev.direction,
          trend: currentTrend,
          regime: regimeKey,
          score: 3,
          reason: `Simple ${stTag} pullback re-entry ${currentTrend}`,
          setup: 'SUPERTREND_ONLY',
          stopLoss: currentTrend === 'UP' ? st.lowerBand : st.upperBand,
        };
      }
    }

    return null;
  }

  /**
   * Simple evaluation: Supertrend-only with no SMC complexity
   */
  async _evaluateSimple(candles, spot, vix, referenceTs, signalMode = 'supertrend') {
    const view = buildTimeframeView(candles);
    if (view.m5.length < 60) {
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `insufficient 5m bars (${view.m5.length}/60)`,
        setup: signalMode === 'vwapCross' ? 'VWAP_CROSS' : 'SUPERTREND_ONLY'
      };
      return null;
    }

    let simple;
    if (signalMode === 'vwapCross') {
      // VWAP crossover on the last COMPLETED 5-minute bar, and only once per bar. Reading the
      // bar while it forms fires on wicks, and re-reading it re-enters straight after a stop.
      const bars = view.m5.slice();
      const minuteOf = c => Math.floor(new Date(c.date).getTime() / 60000);
      if (bars.length && minuteOf(candles[candles.length - 1]) % 5 !== 4) bars.pop();
      const signalBar = bars[bars.length - 1];
      const barEnd = minuteOf(signalBar) - (minuteOf(signalBar) % 5) + 4;
      const vwapState = VWAPEngine.calculate(candles.filter(c => minuteOf(c) <= barEnd));
      const isNewBar = this._lastCrossBar !== barEnd;
      const sig = isNewBar ? evaluateVWAPCross(bars, vwapState, this.cfg.vwapCfg || {}) : null;
      if (sig) this._lastCrossBar = barEnd;
      simple = sig
        ? { direction: sig.direction, score: 3, reason: `VWAP cross ${sig.direction}`, setup: 'VWAP_CROSS', stopLoss: sig.stopLevel }
        : null;
      if (!simple) {
        this.lastSignal = {
          direction: 'NEUTRAL',
          score: 0,
          reason: 'no vwap crossover',
          setup: 'VWAP_CROSS'
        };
      }
    } else {
      simple = this._generateSimpleSignal(view, referenceTs, vix);
      if (!simple) {
        this.lastSignal = {
          direction: 'NEUTRAL',
          score: 0,
          reason: 'no supertrend signal',
          setup: 'SUPERTREND_ONLY'
        };
      }
    }
    if (!simple) return null;

    // Step 4 — adaptive VIX-scaled structural stop (mutates simple.stopLoss)
    const adaptive = this._applyAdaptiveExits(simple, view, spot, vix);

    const optionType = simple.direction === 'BUY_CALL' ? 'CE' : 'PE';

    const expiry = this.optionsChain.currentExpiry;
    let isExpiryDay = false;
    if (expiry) {
      const dte = getDTE(expiry, referenceTs);
      isExpiryDay = dte < 1;
    }

    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    let selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) {
      log.info(`No strike selected for ${optionType}`);
      return null;
    }

    const sizing = this._calculatePositionSize(selectedStrike.price, simple.stopLoss, spot, selectedStrike.delta, {});
    if (!sizing || sizing.lots <= 0) {
      log.info(`No affordable lot size`);
      return null;
    }

    const lots = sizing.lots;
    const lotSize = this.optionsChain.currentLotSize || this.lotSize;

    const slIndexPts = Math.abs(spot - simple.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    // Add direction and return trade object for engine gates
    this.lastSignal = {
      direction: simple.direction,
      score: 3,
      reason: simple.reason,
    };

    log.info(`🎯 SIMPLE TRADE:`, {
      dir: simple.direction,
      symbol: selectedStrike.symbol,
      premium: `₹${selectedStrike.price}`,
      lots,
    });

    return {
      action: 'BUY',
      direction: simple.direction,
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      totalCost: selectedStrike.price * lots * lotSize,

      stopLoss: premiumSL,
      stopLossIndex: simple.stopLoss,
      stopBasis: simple.stopBasis,
      target: premiumTarget,
      trailingStop: this.cfg.exitRules.trailingStopPct,
      trailingActivationPct: this.cfg.exitRules.trailingActivationPct,
      maxPremiumLossPct: adaptive.maxPremiumLossPct,
      breakevenActivationPct: adaptive.breakevenActivationPct,

      iv: selectedStrike.iv,
      delta: selectedStrike.delta,

      signal: {
        direction: simple.direction,
        score: 3,
        confidence: 70,
        confirmations: 1,
        setup: simple.setup,
        reason: simple.reason,
      },

      spot,
      vix,
      expiry: expiry || null,
      dte: expiry ? getDTE(expiry, referenceTs).toFixed(1) : null,
      timestamp: new Date(referenceTs || Date.now()).toISOString(),
    };
  }

  async _evaluateTrendContinuation(candles, spot, vix, referenceTs, regime = null) {
    const view = buildTimeframeView(candles);
    if (view.m5.length < 20) return null;

    // 1. Get current market regime
    const pcr = regime?.pcr || this.optionsChain.getPCR?.() || 1.0;
    const regimeView = regime?.regime
      ? regime
      : this._regimeDetectorFallback.detect(candles, vix, pcr);
    
    // We only trade in TRENDING_UP and TRENDING_DOWN regimes
    const isDown = /DOWN/.test(regimeView.regime);
    const isUp = /UP/.test(regimeView.regime);
    if (!isDown && !isUp) {
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `regime gate: ${regimeView.regime} (trend-continuation ignores non-trending)`,
        regime: regimeView.regime,
      };
      return null;
    }

    // 2. Prepare context inputs for evaluateTrendContinuation
    const vwapState = VWAPEngine.calculate(candles);
    const prevVwapState = VWAPEngine.calculate(candles.slice(0, -1));
    
    const preMarketCtx = this.preMarket.build({
      candles5m: view.m5,
      spot,
      vix,
      pcr,
      maxPain: regime?.maxPain || this.optionsChain.getMaxPain?.() || 0,
      fiiBias: regime?.fiiBias || null,
      futuresData: null,
      referenceTs,
    });
    
    const prevClose = candles[candles.length - 2]?.close;
    const atrAbs = atrFromTail(candles);

    // 3. Call evaluator
    const tcOpts = this.cfg.trendContinuation || {};
    const tcResult = evaluateTrendContinuation({
      regime: regimeView.regime,
      spot,
      prevClose,
      vwap: vwapState?.vwap,
      prevVwap: prevVwapState?.vwap,
      pdh: preMarketCtx?.pdh,
      atrAbs
    }, tcOpts);

    if (!tcResult) return null;

    // 4. Position parameters
    const optionType = tcResult.optionType; // 'CE' or 'PE'
    const expiry = this.optionsChain.currentExpiry;
    let isExpiryDay = false;
    if (expiry) {
      const dte = getDTE(expiry, referenceTs);
      isExpiryDay = dte < 1;
    }

    // Force Delta >= 0.50 (ATM/ITM strike selection)
    const strikeParams = {
      mode: 'ITM',
      preferredDelta: 0.6,
      minDelta: 0.45,
      maxDelta: 0.85
    };
    
    let selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection,
      ...strikeParams,
    });

    if (!selectedStrike) {
      log.info(`No strike selected for ${optionType}`);
      return null;
    }

    // 5. Sizing & SL/Target Translation
    const stopLossIndex = tcResult.stopLossIndex;
    const targetIndex = tcResult.targetIndex;

    const sizing = this._calculatePositionSize(selectedStrike.price, stopLossIndex, spot, selectedStrike.delta, {});
    if (!sizing || sizing.lots <= 0) {
      log.info(`No affordable lot size`);
      return null;
    }

    const lots = sizing.lots;
    const lotSize = this.optionsChain.currentLotSize || this.lotSize;

    // Translate spot SL/TGT to premium via delta
    const slIndexPts = Math.abs(spot - stopLossIndex);
    const tgtIndexPts = Math.abs(spot - targetIndex);
    const absDelta = Math.abs(selectedStrike.delta);
    
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    let premiumTarget = +(selectedStrike.price + tgtIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumTarget) || premiumTarget < 1) premiumTarget = +(selectedStrike.price * 2.0).toFixed(2);

    // Save state
    this.lastSignal = {
      direction: tcResult.direction,
      score: 8, // A+ setup conviction
      reason: tcResult.reason,
      regime: regimeView.regime,
    };

    log.info(`🎯 TREND_CONT TRADE:`, {
      dir: tcResult.direction,
      symbol: selectedStrike.symbol,
      premium: `₹${selectedStrike.price}`,
      lots,
      reason: tcResult.reason,
    });

    return {
      action: 'BUY',
      direction: tcResult.direction,
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      totalCost: selectedStrike.price * lots * lotSize,

      stopLoss: premiumSL,
      stopLossIndex,
      stopBasis: 'structural',
      target: premiumTarget,
      trailingStop: this.cfg.exitRules?.trailingStopPct ?? 15,
      trailingActivationPct: this.cfg.exitRules?.trailingActivationPct ?? 25,
      maxPremiumLossPct: this.cfg.exitRules?.maxPremiumLossPct ?? 40,
      breakevenActivationPct: this.cfg.exitRules?.breakevenActivationPct ?? 999,

      iv: selectedStrike.iv,
      delta: selectedStrike.delta,

      signal: {
        direction: tcResult.direction,
        score: 8,
        confidence: 85,
        confirmations: 2,
        setup: tcResult.setup,
        reason: tcResult.reason,
      },

      spot,
      vix,
      expiry: expiry || null,
      dte: expiry ? getDTE(expiry, referenceTs).toFixed(1) : null,
      timestamp: new Date(referenceTs || Date.now()).toISOString(),
    };
  }

  _evaluateTrendContinuationIncremental(view, spot, vix, referenceTs, vwapState, smcState, avwap, futBar, fii) {
    const candles = view.m1;
    if (view.m5.length < 20) return null;

    // 1. Get current market regime
    const pcr = fii?.ratio || 1.0;
    const regimeView = this._regimeDetectorFallback.detect(view.m5, vix, pcr);
    
    // We only trade in TRENDING_UP and TRENDING_DOWN regimes
    const isDown = /DOWN/.test(regimeView.regime);
    const isUp = /UP/.test(regimeView.regime);
    if (!isDown && !isUp) {
      return null;
    }

    // 2. Prepare context inputs
    const prevVwapState = VWAPEngine.calculate(candles.slice(0, -1));
    
    const preMarketCtx = this.preMarket.build({
      candles5m: view.m5,
      spot,
      vix,
      pcr,
      maxPain: 0,
      fiiBias: fii || null,
      futuresData: null,
      referenceTs,
    });
    
    const prevClose = candles[candles.length - 2]?.close;
    const atrAbs = atrFromTail(candles);

    // 3. Call evaluator
    const tcOpts = this.cfg.trendContinuation || {};
    const tcResult = evaluateTrendContinuation({
      regime: regimeView.regime,
      spot,
      prevClose,
      vwap: vwapState?.vwap,
      prevVwap: prevVwapState?.vwap,
      pdh: preMarketCtx?.pdh,
      atrAbs
    }, tcOpts);

    if (!tcResult) return null;

    // 4. Position parameters
    const optionType = tcResult.optionType; // 'CE' or 'PE'
    const expiry = this.optionsChain.currentExpiry;
    const refDate = typeof referenceTs === 'string' ? new Date(referenceTs) : referenceTs;
    const isExpiryDay = expiry && (new Date(expiry) - refDate) / 864e5 < 1;

    // Force Delta >= 0.50 (ATM/ITM strike selection)
    const strikeParams = {
      mode: 'ITM',
      preferredDelta: 0.6,
      minDelta: 0.45,
      maxDelta: 0.85
    };
    
    let selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection,
      ...strikeParams,
    });

    if (!selectedStrike) return null;

    // 5. Sizing & SL/Target Translation
    const stopLossIndex = tcResult.stopLossIndex;
    const targetIndex = tcResult.targetIndex;

    const sizing = this._calculatePositionSize(selectedStrike.price, stopLossIndex, spot, selectedStrike.delta, {});
    if (!sizing || sizing.lots <= 0) return null;

    const lots = sizing.lots;
    const lotSize = this.optionsChain.currentLotSize || this.lotSize;

    // Translate spot SL/TGT to premium via delta
    const slIndexPts = Math.abs(spot - stopLossIndex);
    const tgtIndexPts = Math.abs(spot - targetIndex);
    const absDelta = Math.abs(selectedStrike.delta);
    
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    let premiumTarget = +(selectedStrike.price + tgtIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumTarget) || premiumTarget < 1) premiumTarget = +(selectedStrike.price * 2.0).toFixed(2);

    return {
      action: 'BUY',
      direction: tcResult.direction,
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      totalCost: selectedStrike.price * lots * lotSize,

      stopLoss: premiumSL,
      stopLossIndex,
      stopBasis: 'structural',
      target: premiumTarget,
      trailingStop: this.cfg.exitRules?.trailingStopPct ?? 15,
      trailingActivationPct: this.cfg.exitRules?.trailingActivationPct ?? 25,
      maxPremiumLossPct: this.cfg.exitRules?.maxPremiumLossPct ?? 40,
      breakevenActivationPct: this.cfg.exitRules?.breakevenActivationPct ?? 999,

      iv: selectedStrike.iv,
      delta: selectedStrike.delta,

      signal: {
        direction: tcResult.direction,
        score: 8,
        setup: tcResult.setup,
        reason: tcResult.reason,
      },

      spot,
      vix,
      expiry: expiry || null,
      dte: expiry ? ((new Date(expiry) - refDate) / 864e5).toFixed(1) : null,
      timestamp: refDate.toISOString ? refDate.toISOString() : new Date(refDate).toISOString(),
    };
  }

  /**
   * Simple evaluation for V5 engine: uses pre-computed view
   */
  async _evaluateSimpleIncremental(view, spot, vix, referenceTs) {
    const m5 = view.m5;
    if (!m5 || m5.length < 60) return null;

    const simple = this._generateSimpleSignal(view, referenceTs, vix);
    if (!simple) return null;

    // Step 4 — adaptive VIX-scaled structural stop (mutates simple.stopLoss)
    const adaptive = this._applyAdaptiveExits(simple, view, spot, vix);

    const optionType = simple.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    let isExpiryDay = false;
    if (expiry) {
      const dte = getDTE(expiry, referenceTs);
      isExpiryDay = dte < 1;
    }

    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    let selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) return null;

    const lotSize = this.optionsChain.currentLotSize || this.lotSize;
    const maxLots = Math.floor(this.capital / (selectedStrike.price * lotSize));
    const lots = Math.max(1, Math.min(5, maxLots));

    const slIndexPts = Math.abs(spot - simple.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    return {
      action: 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      stopLoss: premiumSL,
      stopLossIndex: simple.stopLoss,
      stopBasis: simple.stopBasis,
      target: premiumTarget,
      maxPremiumLossPct: adaptive.maxPremiumLossPct,
      breakevenActivationPct: adaptive.breakevenActivationPct,
      iv: selectedStrike.iv,
      delta: selectedStrike.delta,
      signal: {
        direction: simple.direction,
        score: 3,
        setup: simple.setup,
        reason: simple.reason,
      },
      spot,
      vix,
      expiry: expiry || null,
      dte: expiry ? getDTE(expiry, referenceTs).toFixed(1) : null,
      timestamp: referenceTs?.toISOString ? referenceTs.toISOString() : new Date().toISOString(),
    };
  }

  /**
   * Sync version of simple evaluation for backtest-v5
   */
  _evaluateSimpleIncrementalSync(view, spot, vix, referenceTs) {
    const m5 = view.m5;
    if (!m5 || m5.length < 60) return null;

    const simple = this._generateSimpleSignal(view, referenceTs, vix);
    if (!simple) return null;

    // Step 4 — adaptive VIX-scaled structural stop (mutates simple.stopLoss)
    const adaptive = this._applyAdaptiveExits(simple, view, spot, vix);

    const optionType = simple.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    const isExpiryDay = expiry && (new Date(expiry) - referenceTs) / 864e5 < 1;

    // Simple mode: force ATM selection (delta ~0.5)
    const strikeParams = this.cfg.simpleMode 
      ? { mode: 'ATM', otmOffset: 0 }
      : this._strikeParams(this.capital, isExpiryDay);
    
    const selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) return null;

    const lotSize = this.optionsChain.currentLotSize || this.lotSize;
    const maxLots = Math.floor(this.capital / (selectedStrike.price * lotSize));
    const lots = Math.max(1, Math.min(5, maxLots));

    const slIndexPts = Math.abs(spot - simple.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    return {
      action: 'BUY',
      direction: simple.direction,  // Top-level for engine gates
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      stopLoss: premiumSL,
      stopLossIndex: simple.stopLoss,
      stopBasis: simple.stopBasis,
      target: premiumTarget,
      maxPremiumLossPct: adaptive.maxPremiumLossPct,
      breakevenActivationPct: adaptive.breakevenActivationPct,
      iv: selectedStrike.iv,
      delta: selectedStrike.delta,
      signal: {
        direction: simple.direction,
        score: 3,
        setup: simple.setup,
        reason: simple.reason,
      },
      spot,
      vix,
      expiry: expiry || null,
      dte: expiry ? getDTE(expiry, referenceTs).toFixed(1) : null,
      timestamp: referenceTs?.toISOString ? referenceTs.toISOString() : new Date().toISOString(),
    };
  }

  /**
   * Lightweight probability estimation for discretionary filtering.
   * Computes confidence without ML model - based on regime strength + structural clarity.
   */
  _computeLightweightProbability(view, regime) {
    // 1. Regime confidence: trending = higher confidence
    let regimeConfidence = 0.5;
    if (regime.regime === 'TRENDING_UP' || regime.regime === 'TRENDING_DOWN') {
      regimeConfidence = 0.7 + (regime.confidence || 0) * 0.3;
    } else if (regime.regime === 'BREAKOUT') {
      regimeConfidence = 0.6;
    }

    // 2. Structural clarity: clear HTF bias = higher confidence
    const htf = view.m15[view.m15.length - 1]?.close > view.m15[0]?.close ? 1 : 0;
    const mtfClarity = Math.abs(view.m5[view.m5.length - 1]?.close - view.m5[0]?.close) / view.m5[0]?.close || 0;
    
    // 3. Combine: regime 60% + structure 40%
    const directionalProbability = regime.regime === 'TRENDING_UP' ? 0.7 :
                                    regime.regime === 'TRENDING_DOWN' ? 0.3 : 0.5;
    
    const confidence = (regimeConfidence * 0.6) + (Math.min(mtfClarity * 10, 1) * 0.4);
    
    return {
      directionalProbability,
      confidence,
      up: regime.regime === 'TRENDING_UP' ? 0.65 : 0.40,
      down: regime.regime === 'TRENDING_DOWN' ? 0.65 : 0.40,
      flat: 0.20
    };
  }

  /**
   * Calculate ATR (Average True Range) for volatility-adjusted position sizing
   */
  _calculateATR(candles, period = 14) {
    if (!candles || candles.length < period) return null;
    
    const trValues = [];
    for (let i = 1; i < candles.length; i++) {
      const high = candles[i].high;
      const low = candles[i].low;
      const prevClose = candles[i - 1].close;
      const tr = Math.max(
        high - low,
        Math.abs(high - prevClose),
        Math.abs(low - prevClose)
      );
      trValues.push(tr);
    }
    
    if (trValues.length < period) return null;
    
    // Simple moving average of last 'period' TR values
    const recentTR = trValues.slice(-period);
    return recentTR.reduce((a, b) => a + b, 0) / period;
  }

  /**
   * Step 4 — VIX-band multiplier for the structural-stop buffer.
   * Calm tape → tight stop; stressed tape → wider stop. Buffer = ATR × k.
   */
  _vixBandMult(vix) {
    const v = Number(vix);
    if (!Number.isFinite(v)) return 1.5;
    if (v < 12) return 1.0;   // calm
    if (v < 18) return 1.5;   // normal
    if (v < 25) return 2.0;   // elevated
    return 2.5;               // high vol
  }

  /**
   * Step 4 — VIX-scaled hard premium-loss cap (rule 0 backstop, %).
   * Higher VIX → option premium swings more → give the trade more room.
   */
  _vixPremiumCapPct(vix) {
    const v = Number(vix);
    if (!Number.isFinite(v)) return 30;
    if (v < 12) return 25;
    if (v < 18) return 30;
    if (v < 25) return 40;
    return 50;
  }

  /**
   * Step 4 — Adaptive, VIX-scaled structural stop anchored to SMC liquidity.
   * CE: nearest swing LOW below spot − buffer; PE: nearest swing HIGH above spot + buffer.
   * buffer = ATR(m5) × VIX-band k. Falls back to the ST band when no swing is found
   * or the swing is absurdly far (capped at 2.5% of spot).
   * Mutates `simple.stopLoss` in place and returns exit knobs for the trade object.
   */
  _applyAdaptiveExits(simple, view, spot, vix) {
    const m5 = view?.m5 || [];
    const dir = simple.direction;
    const fallback = simple.stopLoss; // Supertrend band
    const atr = this._calculateATR(m5, 14) || (spot * 0.002);
    const k = this._vixBandMult(vix);
    const buffer = atr * k;

    let level = null;
    try {
      this.smcEngine.update(m5);
      const sw = this.smcEngine.swings || {};
      if (dir === 'BUY_CALL') {
        const lows = (sw.lows || []).map(s => s && s.price).filter(p => Number.isFinite(p) && p < spot);
        if (lows.length) level = Math.max(...lows); // closest swing low below spot
      } else {
        const highs = (sw.highs || []).map(s => s && s.price).filter(p => Number.isFinite(p) && p > spot);
        if (highs.length) level = Math.min(...highs); // closest swing high above spot
      }
    } catch { level = null; }

    let stop = level != null
      ? (dir === 'BUY_CALL' ? level - buffer : level + buffer)
      : fallback;

    // Bound: cap structural distance at 2.5% of spot; sanity-fallback to ST band.
    const maxDist = spot * 0.025;
    if (dir === 'BUY_CALL') {
      if (spot - stop > maxDist) stop = spot - maxDist;
      if (!(stop < spot) || !Number.isFinite(stop)) stop = fallback;
    } else {
      if (stop - spot > maxDist) stop = spot + maxDist;
      if (!(stop > spot) || !Number.isFinite(stop)) stop = fallback;
    }

    simple.stopLoss = +Number(stop).toFixed(2);
    simple.stopBasis = level != null ? 'SMC_LIQUIDITY' : 'ST_BAND';
    simple.atr = +Number(atr).toFixed(2);
    simple.vixBandK = k;

    return {
      maxPremiumLossPct: this._vixPremiumCapPct(vix),
      breakevenActivationPct: 12, // soften the +5% hair-trigger; let winners breathe
    };
  }

  /**
   * Step 2 — lightweight, deterministic regime classifier for simple mode.
   * Decouples ST selection from the heavy HMM detector (no per-bar HMM cost).
   *  - VOLATILE: VIX ≥ 20 (or ATR% ≥ 0.25 when VIX absent) → widen ST, fewer whipsaws.
   *  - TREND:    Kaufman efficiency ratio ≥ 0.35 over last 20 m5 closes → directional.
   *  - QUIET:    VIX < 12 (or ATR% < 0.10) and not trending → more sensitive ST.
   *  - CHOP:     everything else → widen ST to avoid false flips.
   */
  _classifySimpleRegime(view, vix) {
    const m5 = view?.m5 || [];
    const closes = m5.map(c => c.close);
    const price = closes[closes.length - 1] || 0;
    const atr = this._calculateATR(m5, 14) || 0;
    const atrPct = price ? (atr / price) * 100 : 0;

    const N = Math.min(20, closes.length);
    let er = 0;
    if (N >= 5) {
      const seg = closes.slice(-N);
      const net = Math.abs(seg[seg.length - 1] - seg[0]);
      let path = 0;
      for (let i = 1; i < seg.length; i++) path += Math.abs(seg[i] - seg[i - 1]);
      er = path > 0 ? net / path : 0;
    }

    // NOTE: Number(null) === 0 (finite), so guard explicitly for absent VIX.
    const hasVix = vix != null && Number.isFinite(Number(vix));
    const v = hasVix ? Number(vix) : NaN;
    const highVol = hasVix ? v >= 20 : atrPct >= 0.25;
    const lowVol = hasVix ? v < 12 : atrPct < 0.10;

    if (highVol) return 'VOLATILE';
    if (er >= 0.35) return 'TREND';
    if (lowVol) return 'QUIET';
    return 'CHOP';
  }

  /**
   * Step 2 — pick Supertrend (period, multiplier) for the classified regime.
   * TREND inherits the WFA-tuned base (cfg.indicators.supertrend); other regimes
   * use cfg.regimeSupertrend overrides. Falls back to base when map is disabled.
   */
  _selectSupertrendParams(regimeKey) {
    const base = this.cfg?.indicators?.supertrend || {};
    const map = this.cfg?.regimeSupertrend;
    let chosen = base;
    if (map?.enabled && regimeKey !== 'TREND' && map[regimeKey]) chosen = map[regimeKey];
    const period = Number(chosen.period) || Number(base.period) || 7;
    const multiplier = Number(chosen.multiplier) || Number(base.multiplier) || 2.5;
    return { period, multiplier };
  }

  /**
   * Calculate Days to Expiry (DTE)
   */
  _calculateDTE(expiryDate, referenceTs) {
    if (!expiryDate || !referenceTs) return null;
    const expiry = new Date(expiryDate);
    const now = new Date(referenceTs);
    const diffMs = expiry - now;
    const diffDays = diffMs / (1000 * 60 * 60 * 24);
    return Math.max(0, diffDays);
  }

  /**
   * Get strategy parameters based on current regime.
   * Different regimes require different indicator settings and entry rules.
   * 
   * @param {object} regimeView - regime detection result
   * @returns {object} strategy parameters
   */
  _getRegimeStrategyParams(regimeView, dte = null) {
    const { regime, confidence = 0.5 } = regimeView;
    const isExpiryDay = dte !== null && dte <= 1;
    
    // Base parameters (default)
    const baseParams = {
      // MTF zone strictness: how strict the MTF confluence requirements are
      mtfStrictness: 0.5,
      // Minimum momentum for entry (higher = stricter)
      minMomentum: 0.5,
      // Position size multiplier (1.0 = normal)
      sizeMultiplier: 1.0,
      // Stop loss buffer multiplier (1.0 = normal)
      slBufferMultiplier: 1.0,
      // Whether to require LTF trigger strictly
      requireLtfTrigger: true,
      // Strategy type for logging
      strategyType: 'directional',
      // Option selection: ITM for expiry day range, ATM for normal
      optionSelection: isExpiryDay ? 'ITM' : 'ATM',
      // Expiry day special mode
      expiryDayMode: isExpiryDay
    };

    // SPECIAL: RANGEBOUND + EXPIRY DAY = ITM option buying on S/R bounces
    if ((regime === 'RANGE' || regime === 'RANGEBOUND') && isExpiryDay) {
      return {
        ...baseParams,
        mtfStrictness: 0.3,  // Very permissive - any setup counts
        minMomentum: 0.2,    // Low threshold for S/R bounces
        sizeMultiplier: 0.8, // Reduced size still
        slBufferMultiplier: 1.5,
        requireLtfTrigger: false, // Can override for S/R bounce
        strategyType: 'expiry_range_ITM',
        expiryDayMode: true,
        optionSelection: 'ITM',
        // Special: target premium percentage (not points)
        targetPremiumPct: 50, // 50% of premium as target
        stopLossPremiumPct: 25, // 25% stop loss
        maxHoldMinutes: 45 // Fast exit
      };
    }

    switch (regime) {
      case 'TRENDING_UP':
      case 'TRENDING_DOWN':
        // TRENDING: Use momentum strategy - allow more setups, tighter stops
        return {
          ...baseParams,
          mtfStrictness: 0.4,  // More permissive (more opportunities in trend)
          minMomentum: 0.3,    // Lower threshold (trend is your friend)
          sizeMultiplier: 1.2, // Bigger size in trending market
          slBufferMultiplier: 1.0,
          requireLtfTrigger: true,
          strategyType: 'momentum'
        };

      case 'RANGE':
      case 'RANGEBOUND':
        // RANGE: Use mean reversion - stricter entry, wider stops
        return {
          ...baseParams,
          mtfStrictness: 0.7,  // Stricter (wait for better setups)
          minMomentum: 0.7,    // Higher threshold (don't fight range)
          sizeMultiplier: 0.7, // Smaller size in range
          slBufferMultiplier: 1.5, // Wider stops for range bounces
          requireLtfTrigger: true,
          strategyType: 'mean_reversion'
        };

      case 'VOLATILE':
        // VOLATILE: Reduce size significantly, wider stops, fewer trades
        return {
          ...baseParams,
          mtfStrictness: 0.8,  // Very strict (only best setups)
          minMomentum: 0.8,    // High threshold
          sizeMultiplier: 0.5, // Half size in volatile market
          slBufferMultiplier: 2.0, // Double buffer for volatile
          requireLtfTrigger: true,
          strategyType: 'volatile'
        };

      case 'BREAKOUT':
        // BREAKOUT: Allow with moderate strictness
        return {
          ...baseParams,
          mtfStrictness: 0.5,
          minMomentum: 0.5,
          sizeMultiplier: 1.0,
          slBufferMultiplier: 1.2,
          requireLtfTrigger: true,
          strategyType: 'breakout'
        };

      default:
        return baseParams;
    }
  }

  /**
   * Evaluate the market via the multi-TF SMC pipeline.
   *
   * @param {Array} candles   — 1-min OHLCV candles (rolling window)
   * @param {object} [regime] — optional live regime/PCR/FII context (unused in
   *                            backtest; kept for live wiring)
   * @returns {object|null}   trade recommendation or null
   */
  async evaluate(candles, regime = null) {
    const vix = this.marketData.data?.indiaVIX ?? null;
    const spot = this.marketData.data?.niftySpot ?? null;

    // Need ≥ 60 1-min bars to resample to ≥ 4 15-min bars + pivots
    if (!candles || candles.length < 60 || !spot) return null;

    const referenceTs = this.marketData.data.timestamp || null;

    // SIMPLE MODE: Supertrend-only trend following
    // Skip all SMC/complexity, just use ST(7,2.5) for direction
    if (this.cfg.simpleMode) {
      return this._evaluateSimple(candles, spot, vix, referenceTs);
    }

    // VWAP CROSSOVER MODE — literal cross of session VWAP (added 2026-05-25).
    // Reuses _evaluateSimple's strike/sizing/exit plumbing; only the signal source differs.
    if (this.cfg.vwapCrossMode) {
      return this._evaluateSimple(candles, spot, vix, referenceTs, 'vwapCross');
    }

    // TREND-CONTINUATION MODE (Path D)
    if (this.cfg.trendContinuationMode) {
      return this._evaluateTrendContinuation(candles, spot, vix, referenceTs, regime);
    }

    // ─── RUN LTF (1m) INDICATORS ─────────────────────────────────────────
    const vwapState = VWAPEngine.calculate(candles);
    const smcState = this.smcEngine.update(candles);
    // Stash latest SMC structure on shared marketData so the lifecycle
    // manager's Q-agent can compute smcDistPct without recomputing SMC.
    if (this.marketData?.data) this.marketData.data.smc = smcState;

    // ─── REGIME GATE ─────────────────────────────────────────────────────────
    // v4.3: Reuse the orchestrator's regime when available (avoids double detection
    // and ensures regime consistency). Fallback to internal RegimeDetectorV2 for backtest.
    const pcr = regime?.pcr || this.optionsChain.getPCR?.() || 1.0;
    const regimeView = regime?.regime
      ? regime
      : this._regimeDetectorFallback.detect(candles, vix, pcr);
    if (!TRENDING_REGIMES.has(regimeView.regime)) {
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `regime gate: ${regimeView.regime} (conf ${regimeView.confidence})`,
        regime: regimeView.regime,
      };
      return null;
    }

    // Direction alignment: TRENDING_UP only allows CALL, TRENDING_DOWN only PUT.
    // BREAKOUT is direction-agnostic (the structural setup decides).
    const regimeDirection = regimeView.regime === 'TRENDING_UP' ? 'BUY_CALL'
      : regimeView.regime === 'TRENDING_DOWN' ? 'BUY_PUT'
        : null;

    // ─── REGIME-SPECIFIC STRATEGY SELECTION ───────────────────────────────────
    // Different regimes require different indicator settings and entry rules
    // Get DTE for expiry day detection
    const currentExpiry = this.optionsChain?.currentExpiry;
    const dte = currentExpiry ? this._calculateDTE(currentExpiry, referenceTs) : null;
    const strategyParams = this._getRegimeStrategyParams(regimeView, dte);
    
    // Build the multi-TF view once per evaluation
    const view = buildTimeframeView(candles);
    if (view.m15.length < 12 || view.m5.length < 20) {
      return null; // not enough resample history yet
    }

    // ─── STRUCTURED DISCRETION: Compute probability confidence ──────────────
    // This is a lightweight probability estimate for discretionary filtering
    // without requiring full ML model loading
    const probability = this._computeLightweightProbability(view, regimeView);
    view.probability = probability; // Attach to view for setup-detector

    // ─── ATR Calculation for dynamic position sizing ─────────────────────
    const atrPeriod = this.cfg.indicators?.atr?.period || 14;
    const atrCurrent = this._calculateATR(candles, atrPeriod);
    const atrMedian = this._calculateATR(candles.slice(0, -atrPeriod), atrPeriod) || atrCurrent;
    const sizingOptions = {
      probabilityConfidence: probability?.confidence || 0.5,
      atrCurrent,
      atrMedian,
      // Phase 6.0 WS2: pull current risk-state if orchestrator supplied it
      riskState: this._currentRiskState || null,
      // Phase 6.0 WS1: per-trade slippage buffer override (else config default)
      slippageBufferPct: this._slippageBufferPct,
    };

    // Store for passing to _calculatePositionSize
    this._currentSizingOptions = sizingOptions;

    // ─── CONTEXT ENGINE: Get Volume Profile + Options Volume + AVWAP data ───
    // Phase 9.1: Feed real-time futures candle (with actual volume) so VP builds
    // on real institutional volume, not spot's zero-volume candle.
    this.contextEngine.setOptionsChain(this.optionsChain);
    const futuresCandle = this.marketData?.data?.currentFuturesCandle || candles[candles.length - 1];
    const ctxSnapshot = this.contextEngine.update({ futuresCandle, vix }, { indiaVIX: vix });
    const vpData = ctxSnapshot?.vp || {};
    const optVol = ctxSnapshot?.optionsVolume?.current || {};
    
    // Add volume profile + options volume for confluence
    const vpLevels = vpData?.developing || {};
    const volumeProfile = {
      poc: vpLevels.poc || null,
      vah: vpLevels.vaHigh || null,
      val: vpLevels.vaLow || null,
      profile: vpLevels,
      // Options volume data
      optionsTotal: optVol.total || 0,
      optionsCE: optVol.ce || 0,
      optionsPE: optVol.pe || 0,
      optionsPCR: optVol.total > 0 ? (optVol.pe / optVol.ce) : 1
    };

    // ─── STEP 1: Pre-market context (PDH/PDL/OR — used for diagnostics + future caps) ──
    const preMarketCtx = this.preMarket.build({
      candles5m: view.m5,
      spot,
      vix,
      pcr: regime?.pcr || this.optionsChain.getPCR?.() || 0,
      maxPain: regime?.maxPain || this.optionsChain.getMaxPain?.() || 0,
      fiiBias: regime?.fiiBias || null,
      futuresData: null,   // Same — kept out of backtest; live wiring revisits
      referenceTs,
    });

    // ─── STEP 2: Multi-TF structure analysis ─────────────────────────────
    const structure = this.structureDetector.analyzeMultiTF(view);
    const { htf, ltf } = structure;

    // --- STEP 2b: Institutional Memory Lookup ---
    const memoryBonus = await institutionalMemory.getSimilarityBonus(view, structure, { 
      dte: 4,
      vix,
      fii: preMarketCtx.fii_sentiment
    });
    if (memoryBonus !== 0) {
      log.info(`Institutional Memory: ${memoryBonus > 0 ? 'Similarity Bonus' : 'Trap Penalty'} applied: ${memoryBonus.toFixed(2)}`);
    }
    preMarketCtx.memoryBonus = memoryBonus;

    // Phase 3: composite carried via the regime arg from src/index.js. Pack
    // into preMarketCtx so setup-detector sees it on the live path the same
    // way the incremental/backtest paths see it.
    const _liveCompScore = regime?.fiiCompositeScore;
    if (typeof _liveCompScore === 'number') {
      preMarketCtx.fiiComposite = { score: _liveCompScore, bias: compositeBand(_liveCompScore) };
    }

    // ─── STEP 3: Setup composition (HTF + MTF zone + LTF trigger) ────────
    // Phase 2: pass AVWAP snapshot from contextEngine so the AVWAP confluence
    // gate in setup-detector (line ~250) becomes live, not just a backtest path.
    const setup = this.setupDetector.detect({
      view,
      structure,
      preMarket: preMarketCtx,
      vwap: vwapState,
      smc: smcState,
      avwap: ctxSnapshot?.avwap || null,
      strategyParams,
      volumeProfile
    });

    if (!setup || !setup.setup) {
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: setup?.reason || 'no setup',
        structure,
        diagnostics: setup?.diagnostics,
      };
      return null;
    }

    // Reject setups that fight the regime: in TRENDING_UP only buy CALLs,
    // in TRENDING_DOWN only buy PUTs. BREAKOUT is direction-agnostic.
    if (regimeDirection && setup.direction !== regimeDirection) {
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `regime conflict: setup=${setup.direction} regime=${regimeView.regime}`,
        regime: regimeView.regime,
      };
      return null;
    }

    // ─── STEP 4: Strike selection ────────────────────────────────────────
    const optionType = setup.direction === 'BUY_CALL' ? 'CE' : 'PE';

    // DTE filter — applies in both live and backtest.
    // Expiry day (DTE < 1): allowed when avoidExpiryDay=false; forces ITM strike for delta.
    // Below 0.25 DTE the spread blows out and BSM pricing becomes unreliable.
    const expiry = this.optionsChain.currentExpiry;
    let isExpiryDay = false;
    if (expiry) {
      const dte = getDTE(expiry, referenceTs);
      isExpiryDay = dte < 1;

      if (isExpiryDay && this.cfg.entryRules.avoidExpiryDay) {
        log.info(`Expiry day — skipping (avoidExpiryDay=true)`);
        return null;
      }

      const minDte = isExpiryDay ? 0.25 : Math.max(this.cfg.strikeSelection.preferredDTE?.min ?? 0, 0.5);
      if (dte < minDte) {
        log.info(`DTE too low: ${dte.toFixed(1)} < ${minDte}`);
        return null;
      }
    }

    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    let selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });
    let sizing = selectedStrike
      ? this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta, this._currentSizingOptions)
      : null;

    // Gamma-first: require delta ≥ 0.40. If the capital-adaptive pick falls short
    // (OTM1/OTM2 at small accounts), walk toward ATM then ITM1 — higher delta,
    // not further OTM. Hard-skip if nothing in that band is affordable.
    const MIN_DELTA = 0.40;
    if (!selectedStrike || !sizing || sizing.lots <= 0 || Math.abs(selectedStrike.delta) < MIN_DELTA) {
      let upgraded = null;
      let upgradedSizing = null;
      for (const params of [
        { mode: 'ATM', otmOffset: 0 },
        { mode: 'ITM', otmOffset: 1 },
      ]) {
        const candidate = this.optionsChain.selectStrike(optionType, {
          ...this.cfg.strikeSelection, ...params,
        });
        if (!candidate || Math.abs(candidate.delta) < MIN_DELTA) continue;
        const candidateSizing = this._calculatePositionSize(candidate.price, setup.stopLoss, spot, candidate.delta, this._currentSizingOptions);
        if (candidateSizing && candidateSizing.lots > 0) {
          upgraded = candidate;
          upgradedSizing = candidateSizing;
          break;
        }
      }
      selectedStrike = upgraded;
      sizing = upgradedSizing;
    }

    // Hard gate: no affordable strike at delta ≥ 0.40 → skip the trade entirely.
    if (!selectedStrike || !sizing || sizing.lots <= 0) {
      log.info(`No affordable strike with delta ≥ ${MIN_DELTA}`);
      return null;
    }

    // Final delta check — belt-and-suspenders after all the selection paths above.
    if (Math.abs(selectedStrike.delta) < MIN_DELTA) {
      log.info(`Strike delta ${selectedStrike.delta.toFixed(2)} < min ${MIN_DELTA} — skipping`);
      return null;
    }

    // Minimum entry premium: options below ₹20 have near-zero time value relative
    // to the structural SL distance — any hesitation wipes the premium entirely.
    const MIN_ENTRY_PREMIUM = 20;
    if (selectedStrike.price < MIN_ENTRY_PREMIUM) {
      log.info(`Skip: entry premium ₹${selectedStrike.price.toFixed(1)} < min ₹${MIN_ENTRY_PREMIUM}`);
      return null;
    }

    // ─── STEP 5: Convert structural SL → premium space; use premium-based target ─
    const slIndexPts = Math.abs(spot - setup.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);

    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    // Target premium: read from config so it stays in sync with exit-rules.
    // For 1-lot accounts the trail is the primary exit; this is the hard ceiling
    // on explosive moves that gap past the trail activation level.
    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    const lots = sizing.lots;
    const lotSize = this.optionsChain.currentLotSize || this.lotSize;

    const trade = {
      action: 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize,
      lots,
      quantity: lots * lotSize,
      totalCost: selectedStrike.price * lots * lotSize,
      capitalRiskPct: sizing.capitalRiskPct,

      stopLoss: premiumSL,
      stopLossIndex: setup.stopLoss,
      target: premiumTarget,           // premium target (entry × 1.8) — display
      targetIndex: setup.target,       // diagnostic only — NOT the exit trigger
      trailingStop: this.cfg.exitRules.trailingStopPct,
      trailingActivationPct: this.cfg.exitRules.trailingActivationPct,
      maxPremiumLossPct: this.cfg.exitRules.maxPremiumLossPct ?? 20,

      iv: selectedStrike.iv,
      delta: selectedStrike.delta,
      theta: selectedStrike.theta,
      gamma: selectedStrike.gamma,
      vega: selectedStrike.vega,

      signal: {
        direction: setup.direction,
        score: 3,                                  // all 3 multi-TF gates passed
        confidence: htf.bias === 'BULL' || htf.bias === 'BEAR' ? 70 : 50,
        confirmations: 3,
        setup: setup.setup,
        setupReason: setup.reason,
        reason: `${setup.setup} ${setup.direction} | HTF=${htf.bias} | trigger=${ltf.trigger.type} | VWAP_OK`,
      },

      bias: htf.bias,
      biasConfidence: 70,
      structure: htf.structure,
      setupType: setup.setup,
      htf,
      mtf: { zonesAvailable: setup.diagnostics?.mtf?.zonesAvailable, hitZone: setup.diagnostics?.mtf?.hitZoneType, hitSweep: setup.diagnostics?.mtf?.hitSweepType },
      ltfTrigger: ltf.trigger.type,
      vwap: vwapState,
      smc: smcState,

      spot,
      vix,
      vixAtEntry: vix,
      pcr: preMarketCtx.pcr,
      pdh: preMarketCtx.pdh,
      pdl: preMarketCtx.pdl,
      expiry: expiry || null,    // needed by backtest BSM pricing (T = DTE/365)
      dte: expiry ? getDTE(expiry, referenceTs).toFixed(1) : null,
      timestamp: new Date(referenceTs || Date.now()).toISOString(),
    };

    // ─── STEP 6: XGBoost Meta-Filter (Phase 4) ─────────────────────────────
    const metaScore = this.metaFilter.score(trade, regimeView, this.marketData.data);
    if (!metaScore.approved) {
      log.info(`🧠 META-FILTER REJECTED: ${metaScore.reason} (score: ${metaScore.score?.toFixed(2)})`);
      this.lastSignal = {
        direction: 'NEUTRAL',
        score: 0,
        reason: `meta-filter: ${metaScore.reason}`,
        metaScore,
        setup,
        structure,
      };
      return null;
    }
    trade.metaFilterScore = metaScore.score;
    log.info(`🧠 META-FILTER APPROVED: score=${metaScore.score?.toFixed(2)}`);

    this.lastSignal = {
      direction: setup.direction,
      score: 3,
      reason: trade.signal.reason,
      setup,
      structure,
      vwap: vwapState,
      smc: smcState,
    };

    log.info(`🎯 TRADE:`, {
      setup: setup.setup,
      dir: setup.direction,
      symbol: trade.symbol,
      premium: `₹${trade.premium}`,
      lots,
      cost: `₹${trade.totalCost.toFixed(0)}`,
      SL: `₹${premiumSL} (Index ${setup.stopLoss.toFixed(0)})`,
      target: `₹${premiumTarget} (+${this.cfg.exitRules.targetProfitPct}% prem | IndexRef ${setup.target.toFixed(0)})`,
      strikeMode: strikeParams.mode + (strikeParams.otmOffset ? strikeParams.otmOffset : ''),
      risk: `${sizing.capitalRiskPct.toFixed(2)}%`,
      trigger: ltf.trigger.type,
    });

    return trade;
  }

  /**
    * Calculate position size using dynamic sizing based on:
    * - Base risk per trade (1%)
    * - Probability confidence (higher confidence = larger size)
    * - Volatility (lower ATR = larger size, higher ATR = smaller size)
    * 
    * Formula: lots = base_risk_lots * (prob_confidence / 0.5) * (atr_median / atr_current)
    */
  _calculatePositionSize(premium, slIndex, spot, delta = 0.5, options = {}) {
    const {
      probabilityConfidence = 0.5,
      atrCurrent = null,
      atrMedian = null,
      // Phase 6.0 WS1: slippage buffer for sizing capacity (default 0.5%)
      slippageBufferPct = defaultConfig.execution?.slippageBufferPct ?? 0.5,
      // Phase 6.0 WS2: risk-state aware sizing
      riskState = null, // { consecutiveLosses, dailyLossPct, maxDailyLossPct }
    } = options;

    const capital = this.capital;
    const riskPct = risk.riskPerTrade?.percent || 1.0;
    const riskBudget = capital * (riskPct / 100);

    const slDistance = Math.abs(spot - slIndex);
    if (slDistance <= 0) return { lots: 0, capitalRiskPct: 0 };

    // WS1: inflate effective cost-per-lot by slippage buffer so we don't
    // over-allocate capacity assuming touch-fill. SL/target on the trade
    // recommendation use the un-buffered premium (recalc happens post-fill).
    const buffer = 1 + ((slippageBufferPct || 0) / 100);
    const lotSize = this.optionsChain?.currentLotSize || this.lotSize;
    const costPerLot = premium * lotSize;
    const effectiveCostPerLot = costPerLot * buffer;
    const riskPerLot = Math.max(1, slDistance * Math.abs(delta) * lotSize);

    const baseMaxLotsByRisk = Math.floor(riskBudget / riskPerLot);
    const maxLotsByCost = Math.floor(capital * 0.90 / effectiveCostPerLot);
    const configMaxLots = risk.positionLimits.maxLotsPerTrade;

    let baseLots = Math.min(baseMaxLotsByRisk, maxLotsByCost, configMaxLots);

    // ─── DYNAMIC SIZING: Adjust based on probability confidence and volatility ───
    // Confidence multiplier: 0.5 = neutral, 1.0 = max confidence → up to 2x size
    const confidenceMultiplier = probabilityConfidence / 0.5;

    // Volatility multiplier: lower ATR = larger size (more stable)
    // Higher ATR = smaller size (more volatile = tighter stops needed)
    let volatilityMultiplier = 1.0;
    if (atrCurrent && atrMedian && atrMedian > 0) {
      // Cap at 2x for very low vol, scale down for high vol
      volatilityMultiplier = Math.min(2.0, Math.max(0.5, atrMedian / atrCurrent));
    }

    // WS2: streak + loss-proximity multipliers (defensive scaling)
    const { streakMultiplier, proximityMultiplier } = _riskStateMultipliers(riskState);

    const finalMultiplier = confidenceMultiplier * volatilityMultiplier * streakMultiplier * proximityMultiplier;
    const finalLots = Math.floor(baseLots * finalMultiplier);

    // Small-account fallback: take 1 lot at elevated risk if affordable.
    // WS2: skip the fallback if we're in heavy defense (streak/proximity < 0.5).
    const defensive = streakMultiplier * proximityMultiplier < 0.5;
    if (finalLots <= 0 && effectiveCostPerLot <= capital * 0.90 && !defensive) {
      // Even with fallback, respect minimum confidence threshold
      if (probabilityConfidence >= 0.4) {
        return { lots: 1, capitalRiskPct: (riskPerLot / capital * 100), dynamicSizing: { confidenceMultiplier, volatilityMultiplier, streakMultiplier, proximityMultiplier, finalMultiplier: 1.0 } };
      }
      return { lots: 0, capitalRiskPct: 0, reason: 'low_confidence' };
    }

    if (finalLots <= 0) {
      return { lots: 0, capitalRiskPct: 0, reason: defensive ? 'risk_defensive' : 'no_lots' };
    }

    const capitalRiskPct = (finalLots * riskPerLot) / capital * 100;
    return {
      lots: finalLots,
      capitalRiskPct,
      dynamicSizing: {
        confidenceMultiplier: confidenceMultiplier.toFixed(2),
        volatilityMultiplier: volatilityMultiplier.toFixed(2),
        streakMultiplier: streakMultiplier.toFixed(2),
        proximityMultiplier: proximityMultiplier.toFixed(2),
        finalMultiplier: finalMultiplier.toFixed(2),
      },
    };
  }

  /**
   * Capital-adaptive strike tier: as capital grows, use higher-delta strikes
   * so winning trades actually recover meaningful premium.
   *
   *   < ₹20k  → OTM2  (delta ~0.25) — small account survives on 1 lot
   *   ₹20-35k → OTM1  (delta ~0.35) — better R:R as capital builds
   *   ₹35-60k → ATM   (delta ~0.50) — standard directional trade
   *   > ₹60k  → ITM1  (delta ~0.65) — high delta, trades like a futures proxy
   *
   * On expiry day, gamma burst requires high delta regardless of capital —
   * ITM1 forces us to the right side of the move without chasing OTM lotto.
   */
  _strikeParams(capital, isExpiryDay = false) {
    if (isExpiryDay) return { mode: 'ITM', otmOffset: 1 };
    if (capital >= 60000) return { mode: 'ITM', otmOffset: 1 };
    if (capital >= 35000) return { mode: 'ATM', otmOffset: 0 };
    if (capital >= 20000) return { mode: 'OTM', otmOffset: 1 };
    return { mode: 'OTM', otmOffset: 2 };
  }

  evaluateIncrementalSync(params) {
    const { view, vwap, smc, vix, fii, avwap, futBar, confluenceMode = false, structure: preComputedStructure = null, zones: preComputedZones = null } = params;
    const spot = view.m1[view.m1.length - 1].close;
    if (!spot) return null;

    const referenceTs = view.m1[view.m1.length - 1].date;

    // SIMPLE MODE: Skip all SMC, use Supertrend only
    if (this.cfg.simpleMode) {
      return this._evaluateSimpleIncrementalSync(view, spot, vix, referenceTs);
    }

    // TREND-CONTINUATION MODE
    if (this.cfg.trendContinuationMode) {
      return this._evaluateTrendContinuationIncremental(view, spot, vix, referenceTs, vwap, smc, avwap, futBar, fii);
    }

    const structure = preComputedStructure || this.structureDetector.analyzeMultiTF(view);
    
    let setup;
    if (confluenceMode) {
      const snapshot = this.contextEngine.update(futBar || view.m1[view.m1.length - 1], { indiaVIX: vix });
      if (!structure.ltf?.trigger) return null;
      const zones = preComputedZones || ConfluenceDetector.detect(snapshot, structure, structure.htf, { scoreThreshold: 1 });
      setup = this.setupDetector.detectFromConfluence({ view, structure, zones, preMarket: { fii_sentiment: fii?.sentiment, fiiComposite: _fiiCompositeFromFii(fii) } });
    } else {
      setup = this.setupDetector.detect({ view, structure, preMarket: { fii_sentiment: fii?.sentiment, fiiComposite: _fiiCompositeFromFii(fii) }, vwap, smc, avwap });
    }

    if (!setup || !setup.setup) {
      return null;
    }

    const optionType = setup.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    const isExpiryDay = expiry && (new Date(expiry) - referenceTs) / 864e5 < 1;
    
    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    const selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) {
      return null;
    }

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta, this._currentSizingOptions);
    if (!sizing || sizing.lots <= 0) {
      return null;
    }

    const slIndexPts = Math.abs(spot - setup.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    return {
      action: 'BUY', optionType, symbol: selectedStrike.symbol, strike: selectedStrike.strike,
      premium: selectedStrike.price, entryPrice: selectedStrike.price, orderType: 'MARKET',
      lotSize: this.lotSize, lots: sizing.lots, quantity: sizing.lots * this.lotSize,
      stopLoss: premiumSL, stopLossIndex: setup.stopLoss, target: premiumTarget,
      targetIndex: setup.target, expiry, highWaterMark: selectedStrike.price,
      timestamp: referenceTs.toISOString(), setup: setup.setup, direction: setup.direction
    };
  }

  /**
   * Performance-optimized evaluation for backtesting.
   * Skips expensive resampling and indicator recalculation by taking pre-computed state.
   */
  async evaluateIncremental({ view, vwap, smc, vix, fii, avwap, futBar, confluenceMode = false, structure: preComputedStructure = null, zones: preComputedZones = null }) {
    const spot = view.m1[view.m1.length - 1].close;
    if (!spot) return null;

    const referenceTs = view.m1[view.m1.length - 1].date;

    // SIMPLE MODE: Supertrend-only trend following
    if (this.cfg.simpleMode) {
      return this._evaluateSimpleIncremental(view, spot, vix, referenceTs);
    }

    // TREND-CONTINUATION MODE
    if (this.cfg.trendContinuationMode) {
      return this._evaluateTrendContinuationIncremental(view, spot, vix, referenceTs, vwap, smc, avwap, futBar, fii);
    }

    const structure = preComputedStructure || this.structureDetector.analyzeMultiTF(view);
    
    let setup;
    if (confluenceMode) {
      // Phase 2: Confluence Path
      const snapshot = this.contextEngine.update(futBar || view.m1[view.m1.length - 1], { indiaVIX: vix });
      
      // Optimization: Only detect zones if we have a potential LTF trigger
      if (!structure.ltf?.trigger) return null;

      const zones = preComputedZones || ConfluenceDetector.detect(snapshot, structure, structure.htf, { scoreThreshold: 1 });
      setup = this.setupDetector.detectFromConfluence({ view, structure, zones, preMarket: { fii_sentiment: fii?.sentiment, fiiComposite: _fiiCompositeFromFii(fii) } });
    } else {
      // Phase 1: Legacy Path
      setup = this.setupDetector.detect({
        view,
        structure,
        preMarket: { fii_sentiment: fii?.sentiment, fiiComposite: _fiiCompositeFromFii(fii) },
        vwap,
        smc,
        avwap,
      });
    }

    if (!setup || !setup.setup) return null;

    const optionType = setup.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    const isExpiryDay = expiry && getDTE(expiry, referenceTs) < 1;
    
    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    const selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) return null;

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta, this._currentSizingOptions);
    if (!sizing || sizing.lots <= 0) return null;

    const slIndexPts = Math.abs(spot - setup.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    return {
      action: 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize: this.lotSize,
      lots: sizing.lots,
      quantity: sizing.lots * this.lotSize,
      stopLoss: premiumSL,
      stopLossIndex: setup.stopLoss,
      target: premiumTarget,
      targetIndex: setup.target,
      expiry,
      highWaterMark: selectedStrike.price,
      timestamp: referenceTs.toISOString(),
      setup: setup.setup,
      direction: setup.direction
    };
  }

  /**
   * Performance-optimized evaluation for v3 Confluence Engine.
   */
  async evaluateConfluence({ view, vix, fii, futBar }) {
    const spot = view.m1[view.m1.length - 1].close;
    if (!spot) return null;

    const referenceTs = view.m1[view.m1.length - 1].date;

    // 1. Update Context (AVWAP, VP, etc)
    const snapshot = this.contextEngine.update(futBar || view.m1[view.m1.length - 1], { indiaVIX: vix });

    // 2. Structure Analysis
    const structure = this.structureDetector.analyzeMultiTF(view);

    // 3. Detect Confluence Zones
    const zones = this.confluenceDetector.detect(snapshot, structure);

    // 4. Setup Composition
    const setup = this.setupDetectorV3.detect({
      view,
      zones,
      structure
    });

    if (!setup || !setup.setup) return null;

    // 5. Strike & Position Sizing
    const optionType = setup.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    const isExpiryDay = expiry && getDTE(expiry, referenceTs) < 1;
    
    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    const selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) return null;

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta, this._currentSizingOptions);
    if (!sizing || sizing.lots <= 0) return null;

    const slIndexPts = Math.abs(spot - setup.stopLoss);
    const absDelta = Math.abs(selectedStrike.delta);
    let premiumSL = +(selectedStrike.price - slIndexPts * absDelta).toFixed(2);
    if (premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

    const targetMultiple = 1 + (this.cfg.exitRules.targetProfitPct / 100);
    const premiumTarget = +(selectedStrike.price * targetMultiple).toFixed(2);

    return {
      action: 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      instrument_token: selectedStrike.instrument_token,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      entryPrice: selectedStrike.price,
      orderType: 'MARKET',
      lotSize: this.lotSize,
      lots: sizing.lots,
      quantity: sizing.lots * this.lotSize,
      stopLoss: premiumSL,
      stopLossIndex: setup.stopLoss,
      target: premiumTarget,
      targetIndex: setup.target,
      expiry,
      highWaterMark: selectedStrike.price,
      timestamp: referenceTs.toISOString(),
      setup: setup.setup,
      direction: setup.direction
    };
  }

  recordTrade(trade) { this.tradeHistory.push(trade); }
  setCapital(capital) { if (Number.isFinite(capital) && capital > 0) this.capital = capital; }
  /**
   * Phase 6.0 WS2: orchestrator pushes risk state in before evaluate() so
   * sizing can scale down on losing streaks / loss-budget proximity.
   * @param {{consecutiveLosses:number, dailyLossPct:number, maxDailyLossPct:number}|null} state
   */
  setRiskState(state) { this._currentRiskState = state || null; }
  /** Phase 6.0 WS1: override default slippage buffer (%, applied to costPerLot). */
  setSlippageBufferPct(pct) { this._slippageBufferPct = Number.isFinite(pct) ? pct : undefined; }
  getLastSignal() { return this.lastSignal; }
}

export default DirectionalStrategy;
