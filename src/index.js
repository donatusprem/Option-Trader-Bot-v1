/**
 * Main Orchestrator — ties all modules together.
 * Starts market data feeds, runs strategy evaluation loop,
 * routes through risk management, and serves the dashboard.
 *
 * v2.0 — Self-improving: integrates RegimeDetector, TradeAnalyzer,
 *         and ParameterOptimizer for adaptive learning.
 */

import 'dotenv/config';
import { createLogger, setLogSilent } from './utils/logger.js';
import { isMarketOpen, nowIST, formatDate, formatDateTime, getNextWeeklyExpiry } from './utils/date-utils.js';
import KiteClient from './core/kite-client.js';
import MarketDataEngine from './core/market-data.js';
import TickerManager from './core/kite-ticker.js';
import OptionsChainBuilder from './core/options-chain.js';
import DirectionalStrategy from './strategies/directional.js';
import RiskManager from './risk/risk-manager.js';
import TradeLogger from './execution/trade-logger.js';
import DataCollector from './execution/data-collector.js';
import RegimeDetectorV2 from './analytics/regime-detector-v2.js';
import KiteHeartbeat from './monitoring/kite-heartbeat.js';
import ProbabilityEngine from './analytics/probability-engine.js';
import TradeLifecycleManager, { TradeState } from './execution/lifecycle-manager.js';
import TradeAnalyzer from './analytics/trade-analyzer.js';
import ParameterOptimizer from './analytics/parameter-optimizer.js';
import KiteAuthenticator from './auth/auto-login.js';
import { startDashboard } from './dashboard-server.js';
import VolumeProfileEngine from './analytics/volume-profile.js';
import GiftNiftyTracker from './data-sources/gift-nifty.js';
import ConstituentBreadth from './data-sources/constituents.js';
import UsdInrTracker from './data-sources/usd-inr.js';
import OilGoldTracker from './data-sources/oil-gold.js';
import FiiCompositeScore from './data-sources/fii-composite.js';
import MacroFeatureBundle from './data-sources/feature-bundle.js';
import defaultConfig from '../config/default.json' with { type: 'json' };
import riskConfig from '../config/risk.json' with { type: 'json' };
import strategyConfig from '../config/strategies.json' with { type: 'json' };

const log = createLogger('Main');

// ─── Silent Mode ─────────────────────────────────────────────────────────────
// Suppress console output when LOG_SILENT=1 env var is set,
// or when the --silent CLI flag is passed (e.g. during WFA batch runs).
if (process.env.LOG_SILENT === '1' || process.argv.includes('--silent')) {
  setLogSilent(true);
}

class TradingSystem {
  constructor() {
    this.kite = new KiteClient();
    this.marketData = null; // Initialized in start()
    this.ticker = null;     // Initialized in start()
    this.optionsChain = null;
    this.strategy = null;
    this.riskManager = new RiskManager();
    this.tradeLogger = new TradeLogger();
    
    // Self-improvement modules
    this.tradeAnalyzer = new TradeAnalyzer();
    this.regimeDetectorV2 = new RegimeDetectorV2();
    this.paramOptimizer = new ParameterOptimizer();
    
    // Probability engine for directional predictions
    this.probabilityEngine = new ProbabilityEngine();
    
    this.lifecycle = null; // Initialized in start()

    this.authenticator = new KiteAuthenticator();
    this.dataCollector = new DataCollector();

    // API heartbeat monitor (set after kite client is ready in start())
    this.kiteHeartbeat = null;

    // Macro data sources (Phase 1)
    this.giftNifty = new GiftNiftyTracker(this.kite);
    this.constituents = new ConstituentBreadth(this.kite, null); // marketData wired in start()
    this.usdInr = new UsdInrTracker();
    this.oilGold = new OilGoldTracker();
    this.fiiComposite = new FiiCompositeScore({
      giftNifty: this.giftNifty,
      fiiTracker: this.regimeDetectorV2?.fiiTracker,
      usdInr: this.usdInr,
      constituents: this.constituents,
    });
    this.featureBundle = new MacroFeatureBundle({
      giftNifty: this.giftNifty,
      constituents: this.constituents,
      usdInr: this.usdInr,
      oilGold: this.oilGold,
      fiiComposite: this.fiiComposite,
    });

    this.running = false;
    this.halted = false;
    this.evalInterval = null;
    this.sessionHeartbeatInterval = null;
    this.volumeProfile = new VolumeProfileEngine(0.5); // 0.5 tick size for Nifty
    this.mode = process.env.TRADING_MODE || 'paper'; // 'paper' or 'live'
    this.evalCount = 0;
    this._chainBuilding = false; // Mutex to prevent concurrent chain builds
    this._eodRanDate = null; // YYYY-MM-DD of last EOD run; gates _endOfDayAnalysis to once/day after close
  }

  async start() {
    this._assertLiveTradingAllowed();

    log.info('═══════════════════════════════════════════════');
    log.info('  NIFTY OPTIONS TRADER v2.1 — NAD SNIPER');
    const dashboardPort = process.env.DASHBOARD_PORT || 3006;
    const wsPort = process.env.WS_PORT || 3002;
    log.info(`🔌 WebSocket: ws://localhost:${wsPort}`);
    log.info(`📊 Dashboard: http://localhost:${dashboardPort}`);
    log.info(`  Trade memory: ${this.tradeAnalyzer.getTradeCount()} trades`);
    log.info('═══════════════════════════════════════════════');

    // ─── Initialize Core Early (Safe even without auth) ─────────────
    this.ticker = new TickerManager(this.kite.apiKey, this.kite.accessToken);
    // Auto-relogin on WebSocket authentication errors (e.g., 403 Forbidden)
    this.ticker.on('error', async (err) => {
      if (err && typeof err.message === 'string' && err.message.includes('403')) {
        log.warn('WebSocket 403 error detected, attempting Kite re-authentication...');
        try {
          const newToken = await this.authenticator.generateSession();
          this.kite.setAccessToken(newToken);
          this.ticker.setAccessToken(newToken);
          // Reconnect WebSocket
          this.ticker.disconnect();
          this.ticker.connect();
          log.info('Re-authentication successful, WebSocket reconnected.');
        } catch (e) {
          log.error('Re-authentication failed', { error: e.message });
        }
      }
    });
    this.marketData = new MarketDataEngine(this.kite, this.ticker);
    this.optionsChain = new OptionsChainBuilder(this.kite, this.marketData);

    // Initialize strategy (DirectionalSniper only — VerticalSpread removed in Phase 0)
    log.info('Using Strategy: DIRECTIONAL_SNIPER');
    // Step 1: apply WFA/optimizer params over strategy defaults so optimized-params.json
    // actually drives the live strategy (previously loaded below but never applied).
    const _opParams = this.paramOptimizer.getOptimizedParams();
    const _dirCfg = JSON.parse(JSON.stringify(strategyConfig.directional));
    if (_opParams?.params) {
      _dirCfg.indicators = _dirCfg.indicators || {};
      for (const k of ['supertrend', 'smc', 'ema', 'vwap', 'rsi', 'atr', 'macd', 'bollinger']) {
        if (_opParams.params[k] != null) _dirCfg.indicators[k] = _opParams.params[k];
      }
      const _st = _dirCfg.indicators.supertrend || {};
      log.info(`Applied optimized params v${_opParams.version} → Supertrend(${_st.period},${_st.multiplier})`);
    }
    this.strategy = new DirectionalStrategy(this.optionsChain, this.marketData, _dirCfg);

    // Initialize Kite API heartbeat monitor
    this.kiteHeartbeat = new KiteHeartbeat(this.kite, {
      checkIntervalMs: 900000,  // 15 min
      failureThreshold: 3
    });

    this.lifecycle = new TradeLifecycleManager({
      kite: this.kite,
      marketData: this.marketData,
      tradeLogger: this.tradeLogger,
      riskManager: this.riskManager,
      tradeAnalyzer: this.tradeAnalyzer,
      broadcast: (event, data) => this._broadcastDashboard(event, data)
    });

    // Validate API access or auto-login
    try {
      try {
        const profile = await this.kite.getProfile();
        log.info(`Logged in as: ${profile.user_name} (${profile.user_id})`);
      } catch (err) {
        log.info('Access token invalid or missing. Attempting auto-login via TOTP...');
        const newAccessToken = await this.authenticator.generateSession();
        this.kite.setAccessToken(newAccessToken);
        this.ticker.setAccessToken(newAccessToken);
        const profile = await this.kite.getProfile();
        log.info(`Auto-Logged in as: ${profile.user_name} (${profile.user_id})`);
      }

      const margins = await this.kite.getMargins();
      
      let available = margins.net || margins.available?.cash || 0;
      if (this.mode === 'paper') {
         available = process.env.PAPER_CAPITAL ? parseFloat(process.env.PAPER_CAPITAL) : 12000;
         log.info(`Notice: Overriding Paper Trading starting capital to ₹${available} for simulation.`);
      }
      
      this.riskManager.startingCapital = available;
      log.info(`Available margin: ₹${available.toFixed(2)}`);
      this.strategy.setCapital(available);

      // Sync today's trade count from disk so 1-trade/day gate survives restarts
      this.riskManager.syncTodayTradeCount(this.tradeLogger.getTodayTrades());

    } catch (e) {
      log.warn('Could not connect to Kite API — running in offline/demo mode', { error: e.message });
      if (this.mode === 'paper') {
        const capital = process.env.PAPER_CAPITAL ? parseFloat(process.env.PAPER_CAPITAL) : 12000;
        this.riskManager.startingCapital = capital;
        this.strategy.setCapital(capital);
        log.info(`Paper mode offline: defaulting capital to ₹${capital}`);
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

    // Fetch latest overnight FII data for the RegimeDetectorV2 to use
    log.info('Fetching latest Macro FII Data...');
    try {
      await this.regimeDetectorV2.fiiTracker?.fetchLatestData();
    } catch (e) {
      log.warn('FII Scraper skipped/failed inline', { error: e.message });
    }

    // Phase 5: seed GIFT prevClose from yesterday's daily candle (or disk fallback).
    // Daily rollover is auto-handled inside giftNifty.fetchLatest().
    try {
      await this.giftNifty.seedPrevClose();
    } catch (e) {
      log.warn('GIFT prevClose seed skipped/failed inline', { error: e.message });
    }

    // Start market data feeds
    this.ticker.connect();
    this.marketData.start();
    this.lifecycle.start();
    this.running = true;

    // Phase 1: subscribe constituent tokens + route raw ticks into breadth engine
    try {
      this.constituents.marketData = this.marketData;
      this.constituents.subscribe(this.ticker);
      this.ticker.on('ticks', (ticks) => {
        for (const t of ticks) this.constituents.onTick(t);
      });
    } catch (e) {
      log.warn('Constituent breadth subscribe failed (non-fatal)', { error: e.message });
    }

    // Start Kite API heartbeat monitor
    this.kiteHeartbeat.start();
    log.info('[TradingSystem] Kite API heartbeat monitor started');

    // Listen for data events
    this.marketData.on('price-update', (data) => {
      this._broadcastDashboard('price', data);
    });

    this.marketData.on('vix-update', (data) => {
      this._broadcastDashboard('vix', data);
    });

    this.marketData.on('candle-update', (candle) => {
      this._broadcastDashboard('candle-update', candle);
    });

    this.marketData.on('candle-1m-closed', (candle) => {
      this._broadcastDashboard('candle-closed', candle);
    });

    // Start strategy evaluation loop
    const evalInterval = 5000; // v3.1: 5s precision
    this.evalInterval = setInterval(() => this._evaluationLoop(), evalInterval);

    // Session Heartbeat (Refresh auth every 15 mins by default)
    const heartbeatMs = (defaultConfig.dataRefresh?.sessionHeartbeatMinutes || 15) * 60 * 1000;
    this.sessionHeartbeatInterval = setInterval(() => this._sessionHeartbeat(), heartbeatMs);

    // Fast chain refresh every 15s — keeps LTPs current on dashboard
    this.chainInterval = setInterval(async () => {
      if (!this.running || !isMarketOpen()) return;
      try {
        await this._buildChainSafe();
        const pcr = this.optionsChain.getPCR();
        const maxPain = this.optionsChain.getMaxPain();
        this._broadcastDashboard('chain', this._centeredChainSlice());
        // Re-broadcast regime with fresh PCR/MaxPain without re-running full strategy
        this._broadcastDashboard('regime', {
          regime: this.regimeDetectorV2.getCurrentRegime?.() || this.regimeDetectorV2.currentRegime,
          pcr,
          maxPain,
          fiiBias: this.regimeDetectorV2.fiiTracker?.getBias?.() || null
        });
      } catch (e) {
        log.debug('Chain refresh error', { error: e.message });
      }
    }, defaultConfig.dataRefresh.optionsChainIntervalMs || 5000);

    // Initial evaluation after 10s (let data load)
    setTimeout(() => this._evaluationLoop(), 10000);

    // Start dashboard
    this.dashboardServer = startDashboard(this);

    log.info('System started. Real-time WebSocket enabled.');
  }

  async _evaluationLoop() {
    if (!this.running) return;

    // Check API heartbeat before evaluating — halt if Kite is down
    const heartbeatStatus = this.kiteHeartbeat?.getStatus();
    if (heartbeatStatus && !heartbeatStatus.isHealthy) {
      log.error('[TradingSystem] Kite API DOWN. Halting all trades until recovery.');
      this.halted = true;
      return;
    }
    // Resume if previously halted and API recovered
    if (this.halted && heartbeatStatus?.isHealthy) {
      log.info('[TradingSystem] Kite API recovered. Resuming evaluation.');
      this.halted = false;
    }
    if (this.halted) return;

    this.evalCount++;

    // Check for weekly/monthly resets
    this.riskManager.checkPeriodicResets();

    try {
      const now = nowIST();
      const mins = now.getHours() * 60 + now.getMinutes();

      if (!isMarketOpen()) {
        // EOD analysis: fires once per trading day, only after market close (>= 15:30 IST).
        // Pre-market (before 09:15) is skipped — nothing to analyze yet.
        // Idempotent across the evaluation loop via _eodRanDate (resets implicitly each new day).
        const postClose = mins >= 15 * 60 + 30;
        const today = formatDate(now); // YYYY-MM-DD IST
        if (postClose && this._eodRanDate !== today) {
          this._eodRanDate = today;
          this._endOfDayAnalysis();
        }
        return;
      }

      const spot = this.marketData.data.niftySpot;
      if (!spot) {
        log.debug('Waiting for spot price...');
        return;
      }

      // Phase 1: refresh GIFT Nifty snapshot every ~25s (5 cycles @ 5s eval)
      if (this.evalCount % 5 === 0) {
        this.giftNifty.fetchLatest(spot).catch(() => {});
      }

      // Phase 1: recompute constituent breadth every ~60s (12 cycles)
      if (this.evalCount % 12 === 0) {
        try { this.constituents.computeBreadth(); } catch (_) {}
        // Broadcast macro bundle to dashboard every minute
        try { this._broadcastDashboard('macro-update', this.featureBundle.compute()); } catch (_) {}
      }

      // Phase 1: USD/INR every 5 min (60 cycles), Oil/Gold every 10 min (120 cycles)
      if (this.evalCount % 60 === 0) this.usdInr.fetchLatest().catch(() => {});
      if (this.evalCount % 120 === 0) this.oilGold.fetchLatest().catch(() => {});

      const candles = this.marketData.data.historicalCandles;
      if (!candles || candles.length < 50) {
        log.debug(`Waiting for more candles: ${candles?.length || 0}/50`);
        return;
      }

      // v2.1 Rule: 3-Loss Session Lockout (Still prevent trading, but allow logging)
      const recentTrades = this.tradeLogger.getSummary().lastTrades || [];
      const consecutiveLosses = recentTrades.slice(0, 3).filter(t => t.pnl < 0).length;
      let sessionLocked = false;
      if (consecutiveLosses >= 3) {
        log.warn(`SESSION LOCKOUT: 3 consecutive losses. ${this.mode === 'paper' ? 'PAPER OVERRIDE: Continuing evaluation.' : 'Recording data but disabling entries.'}`);
        sessionLocked = this.mode === 'paper' ? false : true;
      }

      // ─── 1. Build Options Chain ──────────────────────────────────
      await this._buildChainSafe();
      const pcr = this.optionsChain.getPCR();
      const maxPain = this.optionsChain.getMaxPain();

      // ─── 2. Detect Market Regime & SMC ────────────────────────────
      const vix = this.marketData.data.indiaVIX;
      const suppRes = this.optionsChain.getSupportResistance();
      const regime = this.regimeDetectorV2.detect(candles, vix, pcr);
      
      regime.maxPain = maxPain;
      regime.suppRes = suppRes;
      this._broadcastDashboard('regime', regime);

      // ─── 3. Heartbeat Recording (Record BEFORE protection filters) ──
      const atmBuildup = this.optionsChain.chain.get(Math.round(this.marketData.data.niftySpot / 50) * 50);
      // Phase 3: pipe macro composite into the regime arg so setup-detector
      // can gate / score on it via evaluate().
      const _macroBundle = this.featureBundle?.compute?.();
      const _fiiCompositeScore = _macroBundle?.fiiComposite?.score;
      // Phase 6.0 WS2: push current risk-state into strategy so sizing scales down
      // on losing streaks / loss-budget proximity. Pull from RiskManager + config.
      try {
        const startCap = this.riskManager.startingCapital || 1;
        const dailyLossPct = Math.abs(Math.min(0, this.riskManager.dailyPnL)) / startCap * 100;
        this.strategy.setRiskState?.({
          consecutiveLosses: this.riskManager.consecutiveLosses || 0,
          dailyLossPct,
          maxDailyLossPct: 5, // mirrors risk.json circuitBreakers.maxDailyLossPct
        });
      } catch (_) {}
      const recommendation = await this.strategy.evaluate(candles, {
        ...regime,
        suppRes,
        volumeRatio: regime.adaptations?.volumeRatio,
        fiiCompositeScore: typeof _fiiCompositeScore === 'number' ? _fiiCompositeScore : undefined,
      });
      const currentSignal = this.strategy.getLastSignal();
      
      this.dataCollector.record(this.marketData.data, currentSignal, {
        pcr,
        smc: regime.smc,
        mtf: regime.mtf,
        atmBuildup
      });

      this._broadcastDashboard('signal', currentSignal);
      this._broadcastDashboard('chain', this._centeredChainSlice());

      // v3.1: Setup Funnel Heartbeat — log why we AREN'T trading every 60 evaluations (~5-10 mins)
      if (this.evalCount % 60 === 0 && currentSignal?.direction === 'NEUTRAL') {
        log.info(`Setup Heartbeat: HTF=${regime.regime} | Funnel: ${currentSignal.reason}`);
        if (currentSignal.diagnostics?.mtf?.zonesAvailable > 0) {
           log.info(`Available MTF Zones: ${JSON.stringify(currentSignal.diagnostics.mtf)}`);
        }
      }

      // ─── 4. Protection Filters (Daily Limit / Lockout) ─────────────
      // v2.1 Rule: 14:45 Hard Intraday Cutoff
      if (isMarketOpen() && mins >= 14 * 60 + 45) {
        log.debug('Skipping evaluation — intraday cutoff reached (14:45)');
        return;
      }

      // v3.0 Rule: Adaptive Trade Limits (NAD Sniper)
      const todayTrades = this.tradeLogger.getTodayTrades();
      const isPaper = String(this.mode).toLowerCase().trim() === 'paper';
      const adaptiveLimit = regime.adaptations?.maxTradesPerDay || (riskConfig.positionLimits.maxTradesPerDay || 1);
      const maxTrades = isPaper ? 50 : adaptiveLimit; // Higher limit for paper, but still capped
      const isLimitReached = todayTrades.length >= maxTrades;
      
      if (isLimitReached) {
        log.debug(`Skipping: Adaptive limit reached (${todayTrades.length}/${maxTrades}) | Regime: ${regime.regime}`);
        return;
      }

      // v3.0 Rule: No Options Buy on Expiry Day (Removed in v4.2 for strategic ITM rolling)
      /*
      const today = nowIST();
      const nextExpiry = getNextWeeklyExpiry(today);
      const todayStr = `${today.getFullYear()}-${String(today.getMonth()+1).padStart(2,'0')}-${String(today.getDate()).padStart(2,'0')}`;
      const expiryStr = `${nextExpiry.getFullYear()}-${String(nextExpiry.getMonth()+1).padStart(2,'0')}-${String(nextExpiry.getDate()).padStart(2,'0')}`;
      if (todayStr === expiryStr && this.mode !== 'paper') {
        log.debug('Skipping: Expiry day — no fresh option buys (theta decay too high)');
        return;
      }
      */

      // v2.1 Rule: Session Lockout
      if (sessionLocked) return;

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
      // Refresh margins if in live mode to keep sizing accurate
      if (this.mode === 'live' && this.evalCount % 5 === 0) {
        try {
          const margins = await this.kite.getMargins();
          const liveAvailable = margins.net || margins.available?.cash || 0;
          this.riskManager.startingCapital = liveAvailable - this.riskManager.dailyPnL; // calibrate back to start-of-day
          this.strategy.setCapital(liveAvailable);
        } catch (e) {
          log.warn('Could not refresh live margins', { error: e.message });
        }
      }

      const available = this.riskManager.getAvailableMargin();
      const riskCheck = this.riskManager.validate(recommendation, available, vix, regime.adaptations);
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
        const orderType = recommendation.orderType || 'MARKET';
        log.info(`📋 PAPER ${orderType} TRADE: ${recommendation.symbol} @ ₹${recommendation.entryPrice}`);
        
        // Tag trade for lifecycle manager
        recommendation.lifecycleState = TradeState.OPEN; 
        recommendation.status = 'OPEN';
        
        const tradeId = this.tradeLogger.logEntry(recommendation);
        
        this.riskManager.addPosition({ ...recommendation, tradeId });
        this._broadcastDashboard('paper-trade', { ...recommendation, tradeId });
        await this._notifyWebhook('paper-trade', { ...recommendation, tradeId });
      }

    } catch (e) {
      log.error('Evaluation loop error', { error: e.message, stack: e.stack });
    }
  }

  async _sessionHeartbeat() {
    if (this.mode !== 'live') return;
    try {
      log.info('💓 Session Heartbeat: Verifying auth...');
      await this.kite.getProfile();
    } catch (e) {
      log.warn('💓 Heartbeat Failed. Re-authenticating...');
      try {
        const newAccessToken = await this.authenticator.generateSession();
        this.kite.setAccessToken(newAccessToken);
        this.ticker.setAccessToken(newAccessToken);
        this.ticker.disconnect();
        this.ticker.connect();
        log.info('💓 Heartbeat: Re-auth successful.');
      } catch (err) {
        log.error('💓 Heartbeat: Re-auth CRITICAL FAILURE', { error: err.message });
      }
    }
  }

  /** Build chain with mutex to prevent concurrent calls */
  async _buildChainSafe() {
    if (this._chainBuilding) {
      log.debug('Chain build already in progress, skipping');
      return;
    }
    this._chainBuilding = true;
    try {
      await this.optionsChain.buildChain();
    } finally {
      this._chainBuilding = false;
    }
  }

  async _executeTrade(trade) {
    try {
      const orderType = trade.orderType || 'MARKET';
      log.info(`🔥 EXECUTING LIVE ${orderType} TRADE: ${trade.symbol} @ ${trade.entryPrice || 'MKT'}`);

      // Place main order
      const orderResult = await this.kite.placeOrder({
        exchange: 'NFO',
        tradingsymbol: trade.symbol.replace('NFO:', ''),
        transactionType: 'BUY',
        quantity: trade.quantity,
        product: 'NRML',
        orderType: orderType,
        price: orderType === 'LIMIT' ? trade.entryPrice : undefined,
        tag: 'AUTOTRADE'
      });

      trade.orderId = orderResult.order_id;
      trade.status = orderType === 'LIMIT' ? 'PENDING' : 'OPEN';

      // v3.1: Subscribe to the option token for real-time PnL updates
      if (trade.instrumentToken) {
          this.ticker.subscribe([trade.instrumentToken]);
          log.info(`Subscribed to real-time feed for ${trade.symbol} (${trade.instrumentToken})`);
      }
      const tradeId = this.tradeLogger.logEntry(trade);
      
      this._broadcastDashboard('order-status-update', {
        tradeId,
        orderId: trade.orderId,
        status: trade.status,
        price: trade.entryPrice
      });

      // Place GTT stop-loss & take-profit
      let gttPlaced = false;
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
          gttPlaced = true;
        } catch (e) {
          log.error('GTT placement failed — using lifecycle manager fallback', { error: e.message });
          // Fallback: Lifecycle manager will handle exits via evaluateExit rules
          // No GTT = rely on 1s tick monitoring for SL/TP triggers
        }
      }

      // If GTT failed, we must ensure lifecycle manager has the trade
      if (!gttPlaced && this.lifecycle) {
        log.warn(`⚠️ GTT FAILED for ${trade.symbol} — relying on lifecycle manager for exits`);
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
    if (mode === 'live' && !this._isLiveTradingAcknowledged()) {
      log.warn('Live mode rejected: LIVE_TRADING_ACK is not set');
      return false;
    }
    const prev = this.mode;
    this.mode = mode;
    log.info(`Mode changed: ${prev.toUpperCase()} → ${mode.toUpperCase()}`);
    this._broadcastDashboard('mode-change', { mode, prev });
    return true;
  }

  _assertLiveTradingAllowed() {
    if (this.mode === 'live' && !this._isLiveTradingAcknowledged()) {
      throw new Error('Live trading blocked. Set LIVE_TRADING_ACK=I_UNDERSTAND_OPTIONS_RISK only after paper validation.');
    }
  }

  _isLiveTradingAcknowledged() {
    return process.env.LIVE_TRADING_ACK === 'I_UNDERSTAND_OPTIONS_RISK';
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
    const regimeV2Summary = this.regimeDetectorV2.getSummary();
    const probabilities = this.getProbabilitySignal();
    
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
      regimeV2: regimeV2Summary,
      probability: probabilities,
      analysis: this.tradeAnalyzer.getAnalysis(),
      indicatorWeights: this.tradeAnalyzer.getIndicatorWeights(),
      tradeMemory: this.tradeAnalyzer.getTradeCount(),
      strategyName: 'NAD SMC v4',
      heartbeatStatus: this.kiteHeartbeat?.getStatus() || { isHealthy: true, consecutiveFailures: 0, lastCheckTime: null },
      systemHealth: {
        kiteConnected: this.ticker?.connected ?? false,
        apiHealthy: this.kiteHeartbeat?.getStatus()?.isHealthy ?? true,
        halted: this.halted,
        evalIntervalMs: 5000,
        engineRunning: this.running,
        uptime: process.uptime(),
      },
      strategyConfig: {
        strikeMode: 'ITM1 · Δ ~0.65',
        slMode: 'Structural + ATR',
        trailActivate: '+25% · trail 8%',
        breakeven: '+5%',
      },
      macro: this.featureBundle.compute(),
    };
  }

  /** Get probability signal for current market state */
  getProbabilitySignal() {
    try {
      const market = this.marketData.getSnapshot();
      const chain = this.optionsChain.getChainArray();
      
      if (!market.niftySpot) return null;
      
      let totalCallOI = 0, totalPutOI = 0;
      for (const strike of chain) {
        totalCallOI += strike.CE?.oi || 0;
        totalPutOI += strike.PE?.oi || 0;
      }
      
      const marketState = {
        spot: market.niftySpot,
        pcr: totalPutOI > 0 ? totalPutOI / totalCallOI : 1,
        oiChange: 0,
        priceChange: 0,
        vix: market.indiaVix || 18,
        vixChange: 0,
        fiiData: { ratio: 0.5, net: 0, bias: 'Neutral' },
        // Phase 2: feed the macro composite into the probability engine so
        // the fiiBias table key is derived from real-time data, not hardcoded.
        fiiCompositeScore: this.featureBundle?.compute?.()?.fiiComposite?.score ?? 0,
        regime: this.regimeDetectorV2.getCurrentRegime(),
        dayOfWeek: new Date().getDay(),
        timeToExpiry: 3,
        totalCallOI,
        totalPutOI,
        atmIV: this.optionsChain.getATMIV()?.avgIV || 20,
        maxPain: this.optionsChain.getMaxPain(),
        spotChange1d: 0,
        spotChange3d: 0,
        spotChange5d: 0
      };
      
      const result = this.probabilityEngine.computeProbability(marketState);
      return {
        direction: result.direction,
        confidence: result.confidence,
        upProb: Math.round(result.probabilities.up * 100),
        downProb: Math.round(result.probabilities.down * 100),
        flatProb: Math.round(result.probabilities.flat * 100),
        pcrBand: result.features?.pcrBand,
        buildup: result.features?.buildup,
        fiiBias: result.features?.fiiBias
      };
    } catch (e) {
      return null;
    }
  }

  /** Manual liquidation of an open trade */
  async liquidateTrade(tradeId) {
    const trade = this.tradeLogger.trades.find(t => t.id === tradeId);
    if (!trade || trade.status !== 'OPEN') {
      throw new Error('Trade not found or already closed');
    }

    log.info(`Manual liquidation requested for ${tradeId} (${trade.symbol})`);
    
    // Get live price
    const quotes = await this.kite.getQuotes([trade.symbol]);
    const ltp = quotes[trade.symbol]?.last_price || trade.premium;

    if (this.mode === 'live') {
      await this.kite.placeOrder({
        exchange: 'NFO',
        tradingsymbol: trade.symbol.replace('NFO:', ''),
        transactionType: 'SELL',
        quantity: trade.quantity,
        product: 'NRML',
        orderType: 'MARKET',
        tag: 'LIQUIDATE'
      });
    }

    const closed = this.tradeLogger.logExit(tradeId, {
      exitPrice: ltp,
      reason: 'manual-liquidation',
      timestamp: new Date().toISOString()
    });

    this.riskManager.closePosition(trade.symbol, closed.exit.pnl);
    this._broadcastDashboard('trade-exit', closed);
    
    return { success: true, trade: closed };
  }

  stop() {
    this.running = false;
    if (this.evalInterval) clearInterval(this.evalInterval);
    if (this.chainInterval) clearInterval(this.chainInterval);
    if (this.sessionHeartbeatInterval) clearInterval(this.sessionHeartbeatInterval);
    this.kiteHeartbeat?.stop();
    this.lifecycle.stop();
    this.ticker.disconnect();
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
