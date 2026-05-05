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
import PreMarketEngine from '../analytics/pre-market.js';
import { StructureDetector } from '../analytics/structure-detector.js';
import SetupDetector from '../analytics/setup-detector.js';
import RegimeDetector from '../analytics/regime-detector.js';
import { buildTimeframeView } from '../analytics/timeframe.js';
import { getDTE } from '../utils/date-utils.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { SMCEngine } from '../indicators/smc.js';
import { ContextEngine } from '../analytics/context-engine.js';
import { ConfluenceDetector } from '../analytics/confluence-detector.js';
import { SetupDetectorV3 } from '../analytics/setup-detector-v3.js';
import MetaFilter from '../analytics/meta-filter.js';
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
    this.regimeDetector = new RegimeDetector();
    this.volumeProfile = marketData.volumeProfile;
    
    // New LTF Engines
    const smcConfig = this.cfg.indicators?.smc || { swingLength: 1, fvgMinSize: 5, atrPeriod: 14 };
    this.smcEngine = new SMCEngine(smcConfig);

    // Confluence Engine v3
    this.contextEngine = new ContextEngine();
    this.confluenceDetector = new ConfluenceDetector();
    this.setupDetectorV3 = new SetupDetectorV3();

    // XGBoost Meta-Filter (Phase 4)
    this.metaFilter = new MetaFilter({
      enabled: this.cfg.metaFilter?.enabled ?? true,
      minScore: this.cfg.metaFilter?.minScore ?? 0.5,
    });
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

    // ─── RUN LTF (1m) INDICATORS ─────────────────────────────────────────
    const vwapState = VWAPEngine.calculate(candles);
    const smcState = this.smcEngine.update(candles);
    // Stash latest SMC structure on shared marketData so the lifecycle
    // manager's Q-agent can compute smcDistPct without recomputing SMC.
    if (this.marketData?.data) this.marketData.data.smc = smcState;

    // ─── REGIME GATE ─────────────────────────────────────────────────────────
    // v4.3: Reuse the orchestrator's regime when available (avoids double detection
    // and ensures regime consistency). Fallback to internal detection for backtest.
    const pcr = regime?.pcr || this.optionsChain.getPCR?.() || 1.0;
    const regimeView = regime?.regime
      ? regime
      : this.regimeDetector.detect(candles, vix, pcr);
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

    // Build the multi-TF view once per evaluation
    const view = buildTimeframeView(candles);
    if (view.m15.length < 12 || view.m5.length < 20) {
      return null; // not enough resampled history yet
    }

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

    // ─── STEP 3: Setup composition (HTF + MTF zone + LTF trigger) ────────
    // The setup detector enforces the HTF / MTF / LTF gates internally and
    // accumulates rejection counts so we can diagnose the funnel.
    const setup = this.setupDetector.detect({ view, structure, preMarket: preMarketCtx, vwap: vwapState, smc: smcState });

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
      ? this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta)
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
        const candidateSizing = this._calculatePositionSize(candidate.price, setup.stopLoss, spot, candidate.delta);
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
   * Calculate position size using fixed 1% risk per trade.
   * Falls back to 1 lot at elevated risk if 1% < single-lot risk (small accounts).
   */
  _calculatePositionSize(premium, slIndex, spot, delta = 0.5) {
    const capital = this.capital;
    const riskPct = risk.riskPerTrade?.percent || 1.0;
    const riskBudget = capital * (riskPct / 100);

    const slDistance = Math.abs(spot - slIndex);
    if (slDistance <= 0) return { lots: 0, capitalRiskPct: 0 };

    const costPerLot = premium * this.lotSize;
    const riskPerLot = Math.max(1, slDistance * Math.abs(delta) * this.lotSize);

    const maxLotsByRisk = Math.floor(riskBudget / riskPerLot);
    const maxLotsByCost = Math.floor(capital * 0.90 / costPerLot);
    const configMaxLots = risk.positionLimits.maxLotsPerTrade;

    let lots = Math.min(maxLotsByRisk, maxLotsByCost, configMaxLots);

    // Small-account fallback: take 1 lot at elevated risk if affordable.
    // The structural SL anchors the trade to an institutional zone — even if risk
    // exceeds 1%, the zone invalidation gives a clear thesis-based exit.
    if (lots <= 0 && costPerLot <= capital * 0.90) {
      lots = 1;
    }

    if (lots <= 0) return { lots: 0, capitalRiskPct: 0 };

    const capitalRiskPct = (lots * riskPerLot) / capital * 100;
    return { lots, capitalRiskPct };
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
    const structure = preComputedStructure || this.structureDetector.analyzeMultiTF(view);
    
    let setup;
    if (confluenceMode) {
      const snapshot = this.contextEngine.update(futBar || view.m1[view.m1.length - 1], { indiaVIX: vix });
      if (!structure.ltf?.trigger) return null;
      const zones = preComputedZones || ConfluenceDetector.detect(snapshot, structure);
      setup = this.setupDetector.detectFromConfluence({ view, structure, zones, preMarket: { fii_sentiment: fii?.sentiment } });
    } else {
      setup = this.setupDetector.detect({ view, structure, preMarket: { fii_sentiment: fii?.sentiment }, vwap, smc, avwap });
    }

    if (!setup || !setup.setup) return null;

    const optionType = setup.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const expiry = this.optionsChain.currentExpiry;
    const isExpiryDay = expiry && (new Date(expiry) - referenceTs) / 864e5 < 1;
    
    const strikeParams = this._strikeParams(this.capital, isExpiryDay);
    const selectedStrike = this.optionsChain.selectStrike(optionType, {
      ...this.cfg.strikeSelection, ...strikeParams,
    });

    if (!selectedStrike) return null;

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta);
    if (!sizing || sizing.lots <= 0) return null;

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
    const structure = preComputedStructure || this.structureDetector.analyzeMultiTF(view);
    
    let setup;
    if (confluenceMode) {
      // Phase 2: Confluence Path
      const snapshot = this.contextEngine.update(futBar || view.m1[view.m1.length - 1], { indiaVIX: vix });
      
      // Optimization: Only detect zones if we have a potential LTF trigger
      if (!structure.ltf?.trigger) return null;

      const zones = preComputedZones || ConfluenceDetector.detect(snapshot, structure);
      setup = this.setupDetector.detectFromConfluence({ view, structure, zones, preMarket: { fii_sentiment: fii?.sentiment } });
    } else {
      // Phase 1: Legacy Path
      setup = this.setupDetector.detect({
        view,
        structure,
        preMarket: { fii_sentiment: fii?.sentiment },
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

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta);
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

    const sizing = this._calculatePositionSize(selectedStrike.price, setup.stopLoss, spot, selectedStrike.delta);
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
  getLastSignal() { return this.lastSignal; }
}

export default DirectionalStrategy;
