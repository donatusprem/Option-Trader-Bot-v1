/**
 * Directional Strategy — naked call/put buying on Nifty options.
 * Core Phase 1 strategy. Combines signals + strike selection + Kelly sizing.
 */

import { createLogger } from '../utils/logger.js';
import SignalGenerator from '../analytics/signals.js';
import TechnicalIndicators from '../analytics/indicators.js';
import { fractionalKelly } from '../utils/math.js';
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
  }

  /**
   * Evaluate the market and return a trade recommendation (or null).
   * @param {Array} candles - recent OHLCV candles
   * @returns {object|null} trade recommendation
   */
  async evaluate(candles, regime = null) {
    const vix         = this.marketData.data.indiaVIX;
    const adaptations = regime?.adaptations || null;

    // 1. Time-of-day filter (v2.1 Hard Rule)
    const now = new Date();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    const currentTimeMinutes = hours * 60 + minutes;

    // Block 09:15 - 09:45 (Opening Noise)
    if (currentTimeMinutes >= 555 && currentTimeMinutes <= 585) {
      log.info('Blocked Window: 09:15 - 09:45 (Opening Noise)');
      return null;
    }
    // Block 14:30 - 15:20 (Late Theta Acceleration)
    if (currentTimeMinutes >= 870 && currentTimeMinutes <= 920) {
      log.info('Blocked Window: 14:30 - 15:20 (Late Theta Acceleration)');
      return null;
    }

    // Build context for the signal generator
    const candles75 = TechnicalIndicators.resample(candles, 15); // 15 * 5m = 75m

    const context = {
      pcr:          regime?.pcr,
      fiiBias:      regime?.fiiBias,
      ivRank:       this.marketData.data.ivRank || 0,
      niftyFutures: this.marketData.data.niftyFutures,
      threshold:    adaptations?.signalThreshold || cfg.entryRules.minSignalScore,
      candles75,
      maxVwapDist:  1.0 // v2.1 limit
    };

    // 1. Generate signal
    const signal = SignalGenerator.generate(candles, vix, context);
    this.lastSignal = signal;

    const signalStr = signal.signals.map(s => `${s.name}:${s.direction === 'BULLISH' ? '+' : '-'}${s.score}`).join(' ');
    log.info(`Signal: ${signal.direction} | Score: ${signal.score} | Confidence: ${signal.confidence}% | [${signalStr}] | Reason: ${signal.reason}`);

    // No signal — skip
    if (signal.direction === 'NEUTRAL') {
      return null;
    }

    // Time filter active — skip
    if (signal.timeFilter) {
      log.info(`Skipping: ${signal.timeFilter}`);
      return null;
    }

    // Not enough confirmations
    if (signal.confirmations < cfg.entryRules.requiredConfirmations) {
      log.info(`Insufficient confirmations: ${signal.confirmations}/${cfg.entryRules.requiredConfirmations}`);
      return null;
    }

    // 2. Check DTE filter
    const expiry = this.optionsChain.currentExpiry;
    if (expiry) {
      const dte = getDTE(expiry);
      if (dte < cfg.strikeSelection.preferredDTE.min) {
        log.info(`DTE too low: ${dte.toFixed(1)} < ${cfg.strikeSelection.preferredDTE.min} — too close to expiry`);
        return null;
      }
    }

    // 3. Select the best strike (v2.2 Alpha Intelligence)
    const optionType = signal.direction === 'BUY_CALL' ? 'CE' : 'PE';
    let selectedStrike = this.optionsChain.selectStrike(optionType, cfg.strikeSelection);
    
    // Check for A+ Setup (Conviction Override)
    const isAPlusSetup = signal.score >= 9 || (signal.score >= 8 && signal.indicators.volumeRatio >= 1.5);
    if (isAPlusSetup) {
      log.info(`🔥 A+ SETUP DETECTED (Score: ${signal.score}). Activating High-Conviction Aggression.`);
    }

    let sizing = selectedStrike ? this._calculatePositionSize(selectedStrike.price, isAPlusSetup) : null;

    // If unaffordable or delta is too low, hunt for OTM alternatives
    const MIN_DELTA = 0.30; // v2.2 Delta Guard: ensure OTM trade moves with index
    
    if (selectedStrike && (!sizing || sizing.lots <= 0 || Math.abs(selectedStrike.delta) < MIN_DELTA)) {
      log.info(`Preferred strike ${selectedStrike.symbol} (@₹${selectedStrike.price}, Delta: ${selectedStrike.delta}) rejected. Hunting for affordable high-delta OTM alternatives...`);
      
      const adaptiveCriteria = { ...cfg.strikeSelection, mode: 'OTM' };
      const startOffset = cfg.strikeSelection.mode === 'OTM' ? cfg.strikeSelection.otmOffset + 1 : 1;

      for (let offset = startOffset; offset <= 10; offset++) {
        adaptiveCriteria.otmOffset = offset;
        const candidate = this.optionsChain.selectStrike(optionType, adaptiveCriteria);
        if (!candidate) continue;

        // Delta Guard: Don't pick worthless far OTMs
        if (Math.abs(candidate.delta) < MIN_DELTA) {
          log.debug(`Skipping ${candidate.symbol}: Delta ${candidate.delta} < ${MIN_DELTA}`);
          continue;
        }

        const candidateSizing = this._calculatePositionSize(candidate.price, isAPlusSetup);
        if (candidateSizing && candidateSizing.lots > 0) {
          selectedStrike = candidate;
          sizing = candidateSizing;
          log.info(`Adaptive Hunt SUCCESS: Found affordable strike ${selectedStrike.symbol} (@₹${selectedStrike.price}, Delta: ${selectedStrike.delta}) at OTM offset ${offset}`);
          break;
        }
      }
    }

    if (!selectedStrike || !sizing || sizing.lots <= 0) {
      log.info(`Skipping trade: No affordable strikes found with minimum delta ${MIN_DELTA}.`);
      return null;
    }

    // 5. Build trade recommendation
    const trade = {
      action: signal.direction === 'BUY_CALL' ? 'BUY' : 'BUY',
      optionType,
      symbol: selectedStrike.symbol,
      strike: selectedStrike.strike,
      premium: selectedStrike.price,
      lotSize,
      lots: sizing.lots,
      quantity: sizing.lots * lotSize,
      totalCost: selectedStrike.price * sizing.lots * lotSize,
      capitalRiskPct: sizing.capitalRiskPct,
      kellyFraction: sizing.kellyFraction,

      // Exit levels
      stopLoss: +(selectedStrike.price * (1 - cfg.exitRules.stopLossPct / 100)).toFixed(2),
      target: +(selectedStrike.price * (1 + cfg.exitRules.targetProfitPct / 100)).toFixed(2),
      trailingStop: cfg.exitRules.trailingStopPct,
      trailingActivationPct: cfg.exitRules.trailingActivationPct,

      // Greeks at entry
      iv: selectedStrike.iv,
      delta: selectedStrike.delta,
      theta: selectedStrike.theta,
      gamma: selectedStrike.gamma,
      vega: selectedStrike.vega,

      // Signal details
      signal: {
        direction: signal.direction,
        score: signal.score,
        confidence: signal.confidence,
        confirmations: signal.confirmations,
        indicators: signal.indicators,
        signals: signal.signals
      },

      // Metadata
      spot: this.marketData.data.niftySpot,
      vix,
      dte: expiry ? getDTE(expiry).toFixed(1) : null,
      timestamp: new Date().toISOString()
    };

    log.info(`Trade recommendation:`, {
      symbol: trade.symbol,
      premium: trade.premium,
      lots: trade.lots,
      cost: trade.totalCost,
      SL: trade.stopLoss,
      target: trade.target,
      score: trade.signal.score
    });

    return trade;
  }

  /**
   * Calculate position size using fractional risk-constrained Kelly.
   * @param {number} premium - option premium per unit
   * @returns {object} { lots, capitalRiskPct, kellyFraction }
   */
  _calculatePositionSize(premium, isAPlusSetup = false) {
    // Get available capital
    const capital = this.capital;

    // Calculate Kelly fraction from trade history
    let winRate = risk.kelly.defaultWinRate;
    let winLossRatio = risk.kelly.defaultWinLossRatio;

    if (this.tradeHistory.length >= 10) {
      const recent = this.tradeHistory.slice(-risk.kelly.lookbackTrades);
      const wins = recent.filter(t => t.pnl > 0);
      const losses = recent.filter(t => t.pnl <= 0);
      if (wins.length > 0 && losses.length > 0) {
        winRate = wins.length / recent.length;
        const avgWin = wins.reduce((s, t) => s + t.pnl, 0) / wins.length;
        const avgLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0) / losses.length);
        winLossRatio = avgWin / avgLoss;
      }
    }

    // Risk-Constrained Kelly with fractional sizing
    const kellyFraction = fractionalKelly(
      winRate,
      winLossRatio,
      risk.kelly.fractionMultiplier,
      risk.kelly.alpha,
      risk.kelly.beta
    );

    // Cap at configured max
    const cappedFraction = Math.min(kellyFraction, risk.kelly.maxPositionPct / 100);
    let effectiveFraction = Math.max(cappedFraction, risk.kelly.minPositionPct / 100);

    // v2.2 Conviction Boost
    if (isAPlusSetup) {
      const boosted = effectiveFraction * 1.5;
      effectiveFraction = Math.min(boosted, 0.90);
      log.debug(`A+ Setup: Boosting allocation from ${(boosted/1.5*100).toFixed(0)}% to ${(effectiveFraction*100).toFixed(0)}%`);
    }

    // Calculate lots
    const costPerLot = premium * this.lotSize;
    let maxCapitalForTrade = capital * effectiveFraction;

    // v2.1 Small Account Optimization: 
    // If 1 lot is unaffordable at the Kelly fraction but we have enough total margin, 
    // allow buying 1 lot to prevent being 'locked out' of trades.
    const maxGlobalLimit = capital * (risk.positionLimits.maxCapitalDeployedPct / 100);
    if (maxCapitalForTrade < costPerLot && costPerLot <= maxGlobalLimit) {
      log.info(`Small account detected: Overriding Kelly fraction (${(effectiveFraction*100).toFixed(1)}%) to allow 1 lot (Cost: ₹${costPerLot.toFixed(0)})`);
      maxCapitalForTrade = costPerLot;
    }

    const maxLots = Math.floor(maxCapitalForTrade / costPerLot);
    const lots = Math.min(maxLots, risk.positionLimits.maxLotsPerTrade);

    if (lots <= 0) {
      log.info(`Skipping trade: Insufficient capital for even 1 lot (Lot cost: ₹${costPerLot.toFixed(0)}, Total available: ₹${capital.toFixed(0)})`);
      return { lots: 0, capitalRiskPct: 0, kellyFraction: effectiveFraction };
    }

    const capitalRiskPct = ((lots * costPerLot) / capital * 100);

    log.debug('Position sizing', {
      winRate: winRate.toFixed(2),
      winLossRatio: winLossRatio.toFixed(2),
      kellyFraction: (kellyFraction * 100).toFixed(1) + '%',
      effectiveFraction: (effectiveFraction * 100).toFixed(1) + '%',
      costPerLot,
      lots,
      capitalRiskPct: capitalRiskPct.toFixed(1) + '%'
    });

    return { lots, capitalRiskPct, kellyFraction: effectiveFraction };
  }

  /** Record a completed trade for Kelly recalibration */
  recordTrade(trade) {
    this.tradeHistory.push(trade);
  }

  /** Keep sizing aligned with current account/margin state. */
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
