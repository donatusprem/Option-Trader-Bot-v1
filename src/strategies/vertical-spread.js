/**
 * Vertical Spread Strategy v1.0 — Capital Efficient Hedged Pipeline.
 * 
 * Rules (per 'Socrates' Institutional Wisdom):
 * 1. Long Leg: ATM (0.5 Delta).
 * 2. Short Leg: OTM (100-150 pts away).
 * 3. Spread Width: 100 pts.
 * 4. Time Exit: Never hold into expiry (Exit by Wednesday afternoon).
 * 5. Net Cost: ~₹2,000 - ₹5,000 per lot.
 */

import { createLogger } from '../utils/logger.js';
import PreMarketEngine from '../analytics/pre-market.js';
import { StructureDetector } from '../analytics/structure-detector.js';
import SetupDetector from '../analytics/setup-detector.js';
import RegimeDetector from '../analytics/regime-detector.js';
import { buildTimeframeView } from '../analytics/timeframe.js';
import { getDTE } from '../utils/date-utils.js';
import strategyConfig from '../../config/strategies.json' with { type: 'json' };
import riskConfig from '../../config/risk.json' with { type: 'json' };
import defaultConfig from '../../config/default.json' with { type: 'json' };

const log = createLogger('VerticalSpread');
const cfg = strategyConfig.verticalSpread || strategyConfig.debitSpread;
const TRENDING_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);

export class VerticalSpreadStrategy {
  constructor(optionsChain, marketData) {
    this.optionsChain = optionsChain;
    this.marketData = marketData;
    this.lastSignal = null;
    this.capital = Number(process.env.PAPER_CAPITAL || 25000);
    this.lotSize = Number(process.env.NIFTY_LOT_SIZE || defaultConfig.instrument.lotSize);

    this.preMarket = new PreMarketEngine();
    this.structureDetector = new StructureDetector();
    this.setupDetector = new SetupDetector();
    this.regimeDetector = new RegimeDetector();
    this.tradeHistory = [];
    this.backtestMode = false;
    this.lastExitTime = null;
    this.cooldownMinutes = 120; // Socrates: 2-hour cooldown after stop-loss
  }

  setCapital(capital) {
    if (Number.isFinite(capital) && capital > 0) this.capital = capital;
  }

  recordTrade(trade) {
    this.tradeHistory.push(trade);
    if (trade.status === 'CLOSED' || trade.exitReason) {
      this.lastExitTime = new Date(trade.timestamp);
    }
  }

  getLastSignal() {
    return this.lastSignal;
  }

  async evaluate(candles, context = {}) {
    const vix = this.marketData.data.indiaVIX;
    const spot = this.marketData.data.niftySpot;

    if (!candles || candles.length < 60 || !spot) return null;

    const referenceTs = this.marketData.data.timestamp || null;
    const currentDt = referenceTs ? new Date(referenceTs) : new Date();

    // ─── GATING 1: COOLDOWN ──────────────────────────────────────────
    if (this.lastExitTime && (currentDt - this.lastExitTime) / 60000 < this.cooldownMinutes) {
      return null;
    }

    const pcr = context.pcr || this.optionsChain.getPCR?.() || 1.0;
    const regimeView = this.regimeDetector.detect(candles, vix, pcr);

    // ─── GATING 2: REGIME & VIX ──────────────────────────────────────
    if (!TRENDING_REGIMES.has(regimeView.regime) && regimeView.regime !== 'STATIONARY') {
      return null;
    }

    const isBullishRegime = regimeView.regime === 'TRENDING_UP' || (regimeView.regime === 'STATIONARY' && pcr > 1.1);
    if (isBullishRegime && vix > (cfg.entryRules.maxVixBull || 14)) return null;
    if (!isBullishRegime && vix > (cfg.entryRules.maxVixBear || 18)) return null;

    const view = buildTimeframeView(candles);
    const preMarketCtx = this.preMarket.build({
      candles5m: view.m5,
      spot,
      vix,
      pcr,
      referenceTs,
    });

    const structure = this.structureDetector.analyzeMultiTF(view);
    const setup = this.setupDetector.detect({ view, structure, preMarket: preMarketCtx });

    if (!setup || !setup.setup) {
      this.lastSignal = { direction: 'NEUTRAL', reason: setup?.reason || 'no setup' };
      return null;
    }

    // ─── GATING 3: CONFLUENCE ────────────────────────────────────────
    const confluence = setup.diagnostics?.confluence || 3;
    if (confluence < (cfg.entryRules.minConfluence || 4)) {
      this.lastSignal = { direction: 'NEUTRAL', reason: `Low confluence (${confluence}/${cfg.entryRules.minConfluence})` };
      return null;
    }

    // ─── STRIKE SELECTION (DEBIT SPREAD) ──────────────────────────────────
    const isBull = setup.direction === 'BUY_CALL';
    const optionType = isBull ? 'CE' : 'PE';
    
    // 1. Long Leg (ATM)
    const longLeg = this.optionsChain.selectStrike(optionType, {
      mode: 'ATM',
      otmOffset: 0
    });

    // 2. Short Leg (OTM 100pts away)
    const shortLeg = this.optionsChain.selectStrike(optionType, {
      mode: 'OTM',
      otmOffset: 2 // 2 strikes away = 100 pts for Nifty
    });

    if (!longLeg || !shortLeg) {
      log.warn('Could not find both legs for the vertical spread');
      return null;
    }

    const netPremium = longLeg.price - shortLeg.price;
    const totalCost = netPremium * this.lotSize;

    // Capital check: ₹25k account can only afford ~5 lots max, but we limit to 1 per plan.
    if (totalCost > this.capital * 0.40) {
      log.info(`Spread too expensive: ₹${totalCost.toFixed(0)} > 40% capital`);
      return null;
    }

    const trade = {
      id: `spread_${Date.now()}`,
      strategy: 'VERTICAL_SPREAD',
      action: 'BUY_SPREAD',
      optionType,
      longLeg,
      shortLeg,
      entryPrice: netPremium,
      quantity: this.lotSize,
      lots: 1,
      totalCost,
      // Socrates: Hybrid SL (Premium floor at 75% + Structural Spot SL)
      stopLoss: netPremium * (1 - (cfg.exitRules.stopLossPct / 100)), 
      stopLossIndex: setup.stopLoss,
      target: netPremium + (100 * (cfg.exitRules.targetProfitPct / 100)), 
      expiry: longLeg.expiry,
      timestamp: referenceTs || new Date().toISOString(),
      setup: setup.setup,
      reason: `Vertical Spread (${setup.setup}) | Cost: ₹${totalCost.toFixed(0)}`,
      diagnostics: {
        longDelta: longLeg.delta,
        shortDelta: shortLeg.delta,
        netDelta: longLeg.delta - shortLeg.delta,
        confluence
      }
    };

    log.info(`✓ SPREAD SIGNAL: ${trade.reason} | Net Prem: ${netPremium.toFixed(2)}`);
    return trade;
  }
}

export default VerticalSpreadStrategy;
