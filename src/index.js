/**
 * Main Orchestrator — ties all modules together.
 * Starts market data feeds, runs strategy evaluation loop,
 * routes through risk management, and serves the dashboard.
 *
 * v2.0 — Self-improving: integrates RegimeDetector, TradeAnalyzer,
 *         and ParameterOptimizer for adaptive learning.
 */

import 'dotenv/config';
import { createLogger } from './utils/logger.js';
import { isMarketOpen, nowIST, formatDateTime } from './utils/date-utils.js';
import KiteClient from './core/kite-client.js';
import MarketDataEngine from './core/market-data.js';
import OptionsChainBuilder from './core/options-chain.js';
import DirectionalStrategy from './strategies/directional.js';
import RiskManager from './risk/risk-manager.js';
import TradeLogger from './execution/trade-logger.js';
import RegimeDetector from './analytics/regime-detector.js';
import TradeAnalyzer from './analytics/trade-analyzer.js';
import ParameterOptimizer from './analytics/parameter-optimizer.js';
import KiteAuthenticator from './auth/auto-login.js';
import { startDashboard } from './dashboard-server.js';

const log = createLogger('Main');

class TradingSystem {
  constructor() {
    this.kite = new KiteClient();
    this.marketData = new MarketDataEngine(this.kite);
    this.optionsChain = new OptionsChainBuilder(this.kite, this.marketData);
    this.strategy = new DirectionalStrategy(this.optionsChain, this.marketData);
    this.riskManager = new RiskManager();
    this.tradeLogger = new TradeLogger();

    // Self-improvement modules
    this.regimeDetector = new RegimeDetector();
    this.tradeAnalyzer = new TradeAnalyzer();
    this.paramOptimizer = new ParameterOptimizer();
    this.authenticator = new KiteAuthenticator();

    this.running = false;
    this.evalInterval = null;
    this.mode = process.env.TRADING_MODE || 'paper'; // 'paper' or 'live'
    this.evalCount = 0;
  }

  async start() {
    log.info('═══════════════════════════════════════════════');
    log.info('  NIFTY OPTIONS TRADER v2.0 — ADAPTIVE');
    log.info(`  Mode: ${this.mode.toUpperCase()}`);
    log.info(`  Time: ${formatDateTime(nowIST())}`);
    log.info(`  Trade memory: ${this.tradeAnalyzer.getTradeCount()} trades`);
    log.info('═══════════════════════════════════════════════');

    // Validate API access or auto-login
    try {
      try {
        const profile = await this.kite.getProfile();
        log.info(`Logged in as: ${profile.user_name} (${profile.user_id})`);
      } catch (err) {
        log.info('Access token invalid or missing. Attempting auto-login via TOTP...');
        const newAccessToken = await this.authenticator.generateSession();
        this.kite.setAccessToken(newAccessToken);
        const profile = await this.kite.getProfile();
        log.info(`Auto-Logged in as: ${profile.user_name} (${profile.user_id})`);
      }

      const margins = await this.kite.getMargins();
      
      let available = margins.net || margins.available?.cash || 0;
      if (this.mode === 'paper') {
         available = 12000;
         log.info('Notice: Overriding Paper Trading starting capital to ₹12000 for simulation.');
      }
      
      this.riskManager.startingCapital = available;
      log.info(`Available margin: ₹${available.toFixed(2)}`);
    } catch (e) {
      log.warn('Could not connect to Kite API — running in offline/demo mode', { error: e.message });
      if (this.mode === 'paper') {
        this.riskManager.startingCapital = 12000;
        log.info('Paper mode offline: defaulting capital to ₹12,000');
      }
    }

    // Load learned parameters if available
    const optimizedParams = this.paramOptimizer.getOptimizedParams();
    if (optimizedParams) {
      log.info(`Loaded optimized params v${optimizedParams.version} (Sharpe: ${optimizedParams.performance?.sharpe?.toFixed(2)})`);
    }

    // Load indicator weights from learning
    const weights = this.tradeAnalyzer.getIndicatorWeights();
    if (weights.version > 0) {
      log.info(`Loaded learned indicator weights v${weights.version}`);
    }

    // Fetch latest overnight FII data for the RegimeDetector to use
    log.info('Fetching latest Macro FII Data...');
    try {
      await this.regimeDetector.fiiTracker.fetchLatestData();
    } catch (e) {
      log.warn('FII Scraper skipped/failed inline', { error: e.message });
    }

    // Start market data feeds
    this.marketData.start();
    this.running = true;

    // Listen for data events
    this.marketData.on('price-update', (data) => {
      this._broadcastDashboard('price', data);
    });

    this.marketData.on('vix-update', (data) => {
      this._broadcastDashboard('vix', data);
    });

    // Start strategy evaluation loop (every 60 seconds during market hours)
    this.evalInterval = setInterval(() => this._evaluationLoop(), 60000);

    // Fast chain refresh every 15s — keeps LTPs current on dashboard
    this.chainInterval = setInterval(async () => {
      if (!this.running || !isMarketOpen()) return;
      try {
        await this.optionsChain.buildChain();
        const pcr = this.optionsChain.getPCR();
        const maxPain = this.optionsChain.getMaxPain();
        this._broadcastDashboard('chain', this._centeredChainSlice());
        // Re-broadcast regime with fresh PCR/MaxPain without re-running full strategy
        this._broadcastDashboard('regime', {
          regime: this.regimeDetector.currentRegime,
          pcr,
          maxPain,
          fiiBias: this.regimeDetector.fiiTracker.getBias()
        });
      } catch (e) {
        log.debug('Chain refresh error', { error: e.message });
      }
    }, 15000);

    // Initial evaluation after 10s (let data load)
    setTimeout(() => this._evaluationLoop(), 10000);

    // Start dashboard
    this.dashboardServer = startDashboard(this);

    log.info('System started. Waiting for market data...');
  }

  async _evaluationLoop() {
    if (!this.running) return;
    this.evalCount++;

    try {
      const marketOpen = isMarketOpen();
      if (!marketOpen) {
        // End-of-day: run optimization if we haven't today
        if (this.evalCount % 60 === 0) { // check once an hour
          this._endOfDayAnalysis();
        }
        return;
      }

      const spot = this.marketData.data.niftySpot;
      if (!spot) {
        log.debug('Waiting for spot price...');
        return;
      }

      const candles = this.marketData.data.historicalCandles;
      if (!candles || candles.length < 50) {
        log.debug(`Waiting for more candles: ${candles?.length || 0}/50`);
        return;
      }

      // ─── 1. Build Options Chain ──────────────────────────────────
      await this.optionsChain.buildChain();
      const pcr = this.optionsChain.getPCR();
      const maxPain = this.optionsChain.getMaxPain();

      // ─── 2. Detect Market Regime ─────────────────────────────────
      const vix = this.marketData.data.indiaVIX;
      const regime = this.regimeDetector.detect(candles, vix, pcr);
      
      // Inject Max Pain for the dashboard
      regime.maxPain = maxPain;
      this._broadcastDashboard('regime', regime);

      // ─── 3. Evaluate Strategy (with regime adaptations) ──────────
      const recommendation = await this.strategy.evaluate(candles, regime);

      // Broadcast signal to dashboard regardless
      const signal = this.strategy.getLastSignal();
      this._broadcastDashboard('signal', signal);
      this._broadcastDashboard('chain', this._centeredChainSlice());

      if (!recommendation) return;

      // ─── 4. Self-Improvement: Avoidance Check ────────────────────
      const avoidance = this.tradeAnalyzer.shouldAvoid({
        hour: nowIST().getHours(),
        signalScore: recommendation.signal?.score,
        vix,
        regime: regime.regime
      });

      if (avoidance) {
        log.info(`🧠 LEARNED AVOIDANCE: ${avoidance.reason}`);
        this._broadcastDashboard('trade-avoided', {
          trade: recommendation,
          rule: avoidance
        });
        return;
      }

      // ─── 5. Risk Gate ────────────────────────────────────────────
      const available = this.riskManager.startingCapital;
      const riskCheck = this.riskManager.validate(recommendation, available, vix);
      this._broadcastDashboard('risk-check', riskCheck);

      if (!riskCheck.approved) {
        log.info(`Trade REJECTED: ${riskCheck.reason}`);
        this._broadcastDashboard('trade-rejected', {
          trade: recommendation,
          reason: riskCheck.reason,
          checks: riskCheck.checks
        });
        return;
      }

      // ─── 6. Execute ──────────────────────────────────────────────
      recommendation.regime = regime.regime; // tag for learning

      if (this.mode === 'live') {
        await this._executeTrade(recommendation);
      } else {
        log.info(`📋 PAPER TRADE: ${recommendation.symbol} @ ₹${recommendation.premium}`);
        const tradeId = this.tradeLogger.logEntry(recommendation);
        this._broadcastDashboard('paper-trade', { ...recommendation, tradeId });
        await this._notifyWebhook('paper-trade', { ...recommendation, tradeId });
      }

    } catch (e) {
      log.error('Evaluation loop error', { error: e.message, stack: e.stack });
    }
  }

  async _executeTrade(trade) {
    try {
      log.info(`🔥 EXECUTING LIVE TRADE: ${trade.symbol}`);

      // Place main order
      const orderResult = await this.kite.placeOrder({
        exchange: 'NFO',
        tradingsymbol: trade.symbol.replace('NFO:', ''),
        transactionType: 'BUY',
        quantity: trade.quantity,
        product: 'NRML',
        orderType: 'MARKET',
        tag: 'AUTOTRADE'
      });

      trade.orderId = orderResult.order_id;
      const tradeId = this.tradeLogger.logEntry(trade);

      // Place GTT stop-loss & take-profit
      if (trade.stopLoss && trade.target) {
        try {
          await this.kite.placeGTT({
            triggerType: 'two-leg',
            exchange: 'NFO',
            tradingsymbol: trade.symbol.replace('NFO:', ''),
            lastPrice: trade.premium,
            triggerValues: [trade.stopLoss, trade.target],
            orders: [
              {
                exchange: 'NFO',
                tradingsymbol: trade.symbol.replace('NFO:', ''),
                transaction_type: 'SELL',
                quantity: trade.quantity,
                price: trade.stopLoss,
                order_type: 'LIMIT',
                product: 'NRML'
              },
              {
                exchange: 'NFO',
                tradingsymbol: trade.symbol.replace('NFO:', ''),
                transaction_type: 'SELL',
                quantity: trade.quantity,
                price: trade.target,
                order_type: 'LIMIT',
                product: 'NRML'
              }
            ]
          });
          log.info(`GTT placed: SL=${trade.stopLoss}, TP=${trade.target}`);
        } catch (e) {
          log.error('GTT placement failed', { error: e.message });
        }
      }

      this.riskManager.addPosition(trade);
      this._broadcastDashboard('trade-executed', { ...trade, tradeId });
      await this._notifyWebhook('trade-executed', { ...trade, tradeId });

    } catch (e) {
      log.error('Trade execution failed', { error: e.message });
      this._broadcastDashboard('trade-error', { trade, error: e.message });
    }
  }

  /**
   * End-of-day learning — runs after market close.
   * Analyzes today's trades, updates weights, optimizes parameters.
   */
  _endOfDayAnalysis() {
    log.info('═══════════════════════════════════════════════');
    log.info('  END-OF-DAY LEARNING');
    log.info('═══════════════════════════════════════════════');

    // 1. Analyze all trades for patterns
    const analysis = this.tradeAnalyzer.analyze();
    if (analysis) {
      this._broadcastDashboard('analysis', analysis);
      log.info(`Indicator weights updated to v${this.tradeAnalyzer.getIndicatorWeights().version}`);

      if (analysis.recommendations.length > 0) {
        log.info('Recommendations:');
        for (const rec of analysis.recommendations) {
          log.info(`  [${rec.priority}] ${rec.text}`);
        }
      }
    }

    // 2. Run parameter optimization (weekly, or if losing streak)
    const kellyInputs = this.tradeAnalyzer.getKellyInputs();
    if (kellyInputs) {
      log.info(`Kelly update: WinRate=${(kellyInputs.winRate*100).toFixed(1)}%, W/L Ratio=${kellyInputs.winLossRatio.toFixed(2)}`);
    }

    // 3. Optimize parameters every 20 trades
    if (this.tradeAnalyzer.getTradeCount() % 20 === 0 && this.tradeAnalyzer.getTradeCount() > 0) {
      const candles = this.marketData.data.historicalCandles;
      if (candles && candles.length > 100) {
        log.info('Running parameter optimization...');
        const optResult = this.paramOptimizer.optimize(candles);
        if (optResult) {
          this._broadcastDashboard('optimization', optResult);
        }
      }
    }

    // 4. Reset daily risk counters
    this.riskManager.resetDaily();
  }

  /** Returns chain rows centered on ATM (±8 strikes = 17 rows) */
  _centeredChainSlice() {
    const arr = this.optionsChain.getChainArray(); // sorted ascending by strike
    const spot = this.marketData.data.niftySpot || 0;
    const atm = Math.round(spot / 50) * 50;
    const atmIdx = arr.findIndex(r => r.strike >= atm);
    if (atmIdx < 0) return arr.slice(0, 17);
    const start = Math.max(0, atmIdx - 8);
    const end   = Math.min(arr.length, atmIdx + 9);
    return arr.slice(start, end);
  }

  /** Switch trading mode at runtime */
  setMode(mode) {
    if (mode !== 'paper' && mode !== 'live') return false;
    const prev = this.mode;
    this.mode = mode;
    log.info(`Mode changed: ${prev.toUpperCase()} → ${mode.toUpperCase()}`);
    this._broadcastDashboard('mode-change', { mode, prev });
    return true;
  }

  /** POST trade event to external webhook URL if configured */
  async _notifyWebhook(event, trade) {
    const url = process.env.WEBHOOK_URL;
    if (!url) return;
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ event, trade, time: new Date().toISOString() })
      });
      log.info(`Webhook notified: ${event} → ${url}`);
    } catch (e) {
      log.warn('Webhook notification failed', { error: e.message });
    }
  }

  /** WebSocket broadcast to dashboard */
  _broadcastDashboard(event, data) {
    if (this.dashboardServer?.broadcast) {
      this.dashboardServer.broadcast(JSON.stringify({ event, data, time: Date.now() }));
    }
  }

  /** Get full system state for dashboard */
  getSystemState() {
    return {
      mode: this.mode,
      running: this.running,
      market: this.marketData.getSnapshot(),
      signal: this.strategy.getLastSignal(),
      risk: this.riskManager.getStatus(),
      trades: this.tradeLogger.getSummary(),
      openTrades: this.tradeLogger.getOpenTrades(),
      todayTrades: this.tradeLogger.getTodayTrades(),
      chain: this.optionsChain.getChainArray(),
      regime: this.regimeDetector.getSummary(),
      analysis: this.tradeAnalyzer.getAnalysis(),
      indicatorWeights: this.tradeAnalyzer.getIndicatorWeights(),
      tradeMemory: this.tradeAnalyzer.getTradeCount()
    };
  }

  stop() {
    this.running = false;
    if (this.evalInterval) clearInterval(this.evalInterval);
    this.marketData.stop();
    // Run final analysis before shutdown
    this._endOfDayAnalysis();
    log.info('System stopped');
  }
}

// ─── Bootstrap ─────────────────────────────────────────────────────────────────

const system = new TradingSystem();
system.start().catch(e => {
  log.error('Fatal startup error', { error: e.message, stack: e.stack });
  process.exit(1);
});

// Graceful shutdown
process.on('SIGINT', () => {
  log.info('Shutting down...');
  system.stop();
  setTimeout(() => process.exit(0), 1000);
});

process.on('SIGTERM', () => {
  system.stop();
  setTimeout(() => process.exit(0), 1000);
});

export default TradingSystem;
