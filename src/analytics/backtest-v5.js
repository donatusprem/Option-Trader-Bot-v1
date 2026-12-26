/**
 * Backtest Engine v5 — High-performance incremental simulation.
 * Optimized for large (4-year+) datasets and million-bar grid searches.
 */

import { bsmPrice, bsmDelta } from '../utils/math.js';
import { getNextWeeklyExpiry, DAY_MAP } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield, applyProfitLockShield, applyPartialExit, partitionTrade } from '../execution/exit-rules.js';
import defaultConfigV5 from '../../config/default.json' with { type: 'json' };
import { createLogger, setLogSilent } from '../utils/logger.js';
import { optionRoundTripCharges } from '../utils/charges.js';
import { TimeframeAggregator } from './aggregator.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { AVWAPEngine } from '../indicators/avwap.js';
import { SMCEngineIncremental } from '../indicators/smc-incremental.js';
import VolumeProfile from './volume-profile.js';
import RegimeDetectorV2 from './regime-detector-v2.js';
import { StructureDetector } from './structure-detector.js';
import { TechnicalIndicators } from './indicators.js';
import { evaluateRangeReversion } from './range-reversion.js';
import { evaluateTrendContinuation, evaluateORB, atrFromTail } from './momentum-setups.js';
import { evaluateVWAPSignal, evaluateVWAPCross, premiumLevels } from './vwap-signal.js';
import QLearningAgent from './q-learning-agent.js';
import { readFileSync, writeFileSync, existsSync } from 'fs';
import path from 'path';

// Lazy-loaded behind feature flag to avoid side effects in runtime paths
let institutionalMemory = null;
const loadInstitutionalMemory = async () => {
  if (!institutionalMemory && process.env.ENABLE_INSTITUTIONAL_MEMORY === 'true') {
    const module = await import('../services/institutional-memory.js');
    institutionalMemory = new module.default();
    await institutionalMemory.init();
  }
  return institutionalMemory?.isReady() ? institutionalMemory : null;
};

const log = createLogger('Backtest-v5');
const RISK_FREE = 0.065;
const LOT_SIZE = defaultConfigV5.instrument.lotSize;
const SPREAD_PCT_PER_SIDE = defaultConfigV5.execution?.backtestSlippagePctPerSide ?? 0.25;

/**
 * GLOBAL MEMORY CACHE
 * Prevents redundant disk I/O and JSON parsing during 1000+ iteration WFA grid searches.
 */
const GLOBAL_WFA_CACHE = {
  spot: null,
  vix: null,
  fii: null,
  futures: null
};

// Mirrors directional.js TRENDING_REGIMES so V5 enforces the same regime gate
// production runs through evaluate(). evaluateIncremental skips that gate, so
// we apply it from the engine to keep WFA results comparable to the old engine.
const TRENDING_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);
const EXTENDED_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT', 'RANGEBOUND']);
const RELAXED_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT', 'RANGEBOUND', 'HIGH_VOLATILE', 'UNKNOWN']);

// 1m buffer needs ≥ 60 to satisfy directional.evaluate's minimum and feed the
// LTF trigger detector with enough history to spot engulfs / pins / micro-BoS.
const M1_BUFFER_SIZE = 60;
// Regime detector requires ≥ 50 candles of context. Match that on the 5m TF.
const REGIME_WARMUP_BARS = 50;

export class BacktestEngineV5 {
  /**
   * @param {object} kite          — Kite client (or mock)
   * @param {Function} StrategyClass
   * @param {object} [opts]
   * @param {object} [opts.featureBundle] — Phase 2: optional macro feature bundle.
   *   When supplied, each bar enriches `fii` with `compositeScore` so the
   *   strategy / setup-detector can consume it without API surface change.
   *   Pass null in WFA grid runs to keep results comparable to pre-Phase-2.
   */
  constructor(kite, StrategyClass, opts = {}) {
    this.kite = kite;
    this.StrategyClass = StrategyClass;
    this.featureBundle = opts.featureBundle || null;
    this.capital = 100000;
  }

  async run(p) {
    const { fromDate, toDate, interval = 'minute', capital = 100000, weeklyExpiry = 'Thursday' } = p;
    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;

    log.info(`🚀 Starting Optimized Backtest (v5): ${fromDate} to ${toDate}`);
    const candles = await this._fetchCandles(interval, fromDate, toDate);
    if (!candles.length) throw new Error("No candles found");

    if (p.preComputedStates) {
      return this._runWithPrecomputed(candles, p);
    }

    if (p.usePrecomputed === true) {
      const preComputedStates = p.preComputedStates || await BacktestEngineV5.precomputeState(
        candles, this._loadVix(interval), this._loadFii(), null
      );
      return this._runWithPrecomputed(candles, { ...p, preComputedStates });
    }

    return this._runStandard(candles, p);
  }

  async precomputeState(p) {
    const { fromDate, toDate } = p;
    const minuteData = await this._fetchCandles('minute', fromDate, toDate);
    const vixHistory = this._loadVix('minute');
    const fiiHistory = this._loadFii();
    
    const dailyPath = path.resolve(`data_bank/historical/nifty_day.json`);
    const dailyData = JSON.parse(readFileSync(dailyPath, 'utf8')).candles
      .map(c => ({ ...c, date: new Date(c.date).toISOString().split('T')[0] }));
    
    return BacktestEngineV5.precomputeState(minuteData, vixHistory, fiiHistory, dailyData, {
      ...p,
      featureBundle: this.featureBundle
    });
  }

  async _runStandard(candles, p) {
    const { capital = 100000, weeklyExpiry = 'Thursday', interval = '5minute' } = p;
    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;
    // ST params from combo (simple-mode WFA varies these; default to live-bot values)
    const stP = p.customConfig?.indicators?.supertrend?.period ?? 7;
    const stM = p.customConfig?.indicators?.supertrend?.multiplier ?? 2.5;

    // Initialize stateful components
    const agg5m = new TimeframeAggregator(5);
    const agg15m = new TimeframeAggregator(15);
    const vwap = new VWAPEngine();
    const smc = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
    const volumeProfile = new VolumeProfile(0.5);
    const avwap = new AVWAPEngine();
    const regimeDetector = new RegimeDetectorV2();
    this.structureDetector = new StructureDetector();
    const qAgent = new QLearningAgent();

    // Engine-level rejection counters mirror the strategy's setupDetector buckets
    // so WFA can attribute losses to gate type without monkey-patching the strategy.
    const engineRejections = { warmup: 0, regimeChop: 0, regimeConflict: 0, daily: 0, dte: 0, setup: 0 };
    
    // External Data
    const vixMap = this._loadVix(interval);
    const fiiHistory = this._loadFii();
    const futuresMap = this._loadFutures();

    // Mock Objects for Strategy
    const mockMarketData = { data: { niftySpot: 0, indiaVIX: 15, timestamp: '', fiiBias: null, smc: null, volumeProfile } };
    const mockOptionsChain = {
      currentExpiry: null,
      currentLotSize: LOT_SIZE,
      getPCR: () => 1.0,
      selectStrike: (type, criteria) => this._mockSelectStrike(type, criteria, mockMarketData)
    };

    const strategy = new this.StrategyClass(mockOptionsChain, mockMarketData, p.customConfig);
    strategy.capital = capital;
    strategy.backtestMode = true;

    const trades = [];
    let openTrade = null, pendingOrder = null, lastDate = null, dailyTrades = 0, dailyDirection = null;
    // Phase 7.0: track per-day open + previous-day close for synthetic GIFT.
    let dayOpen = null, prevDayClose = null, prevDayLastClose = null;
    // Simple-mode flip tracking: only enter on ST direction change (matches live bot).
    let lastStTrend = null;
    const m1Buffer = [];

    // AVWAP daily-anchor manager: at each new session, seed `session` from the
    // first futures bar and `pdh`/`pdl` from the prior day's extremes. We track
    // the running curDay extremes so that on date roll, today's H/L become
    // tomorrow's PDH/PDL anchors without an extra lookup pass.
    let prevDayHigh = null, prevDayLow = null;
    let curDayHigh = -Infinity, curDayLow = Infinity;
    let curDayDate = null;

    // Simulation Loop
    for (let i = 0; i < candles.length; i++) {
      const bar = candles[i];
      m1Buffer.push(bar);
      if (m1Buffer.length > M1_BUFFER_SIZE) m1Buffer.shift();

      const barDate = bar.date.toISOString().split('T')[0];
      const barDateFull = bar.date.toISOString();
      const currentVix = vixMap.get(barDateFull) || vixMap.get(barDate) || 15;

      // Update stateful components (O(1))
      const c5m = agg5m.update(bar);
      const c15m = agg15m.update(bar);
      const vwapState = vwap.update(bar);
      const smcState = smc.addCandle(bar);
      // Volume profile runs on FUTURES bars (real volume). Spot has no tape —
      // feeding it volumeless bars made the profile degenerate to a TWAP histogram.
      const futBar = futuresMap.get(barDateFull) || null;
      if (futBar) {
        volumeProfile.addCandle(futBar);

        // Daily roll: when the date changes, promote curDay → prevDay and
        // re-seed AVWAP anchors. Session anchor is the first futures bar of
        // the day; PDH/PDL are seeded from yesterday's extremes (skipped on
        // day 1 of the loop when no prior day exists yet).
        if (barDate !== curDayDate) {
          if (curDayDate !== null) {
            prevDayHigh = curDayHigh;
            prevDayLow = curDayLow;
          }
          curDayHigh = -Infinity;
          curDayLow = Infinity;
          curDayDate = barDate;

          avwap.clear();
          avwap.addAnchor('session', futBar);
          if (prevDayHigh != null) {
            avwap.addAnchor('pdh', { ...futBar, high: prevDayHigh, low: prevDayHigh, close: prevDayHigh });
          }
          if (prevDayLow != null) {
            avwap.addAnchor('pdl', { ...futBar, high: prevDayLow, low: prevDayLow, close: prevDayLow });
          }
        }

        avwap.update(futBar);
        if (futBar.high > curDayHigh) curDayHigh = futBar.high;
        if (futBar.low < curDayLow) curDayLow = futBar.low;
      }

      mockMarketData.data.niftySpot = bar.close;
      mockMarketData.data.indiaVIX = currentVix;
      mockMarketData.data.timestamp = barDateFull;
      mockMarketData.data.fiiBias = fiiHistory[barDate] || { sentiment: 'Neutral', ratio: 0.5 };
      mockMarketData.data.smc = smcState;
      
      const expiry = getNextWeeklyExpiry(bar.date, targetDayNum).toISOString();
      mockMarketData.data.currentExpiry = expiry;
      mockOptionsChain.currentExpiry = expiry;

      // Skip evaluation if too early in the day
      const tMin = bar.date.getHours() * 60 + bar.date.getMinutes();
      if (tMin < 9 * 60 + 30 || tMin >= 15 * 60 + 15) continue;

      // 1. Manage Active Trade
      if (openTrade) {
        await this._manageOpenTrade(openTrade, bar, i, trades, (t) => openTrade = t, qAgent, p.useQLearning, p.simpleMode, agg5m.getHistory(), p.learnPatterns);
        if (!openTrade) continue; // Trade closed
      }

      // 2. Manage Pending Order
      if (pendingOrder) {
        if (pendingOrder.optionType === 'CE' ? bar.low <= pendingOrder.limitPriceSpot : bar.high >= pendingOrder.limitPriceSpot) {
          openTrade = { 
            ...pendingOrder, 
            _entryIdx: i, 
            entryDate: barDate,
            _entryView: view,
            _entryStructure: structure
          };
          pendingOrder = null;
          dailyTrades++;
        } else if (i - pendingOrder._signalIdx > 15) {
          pendingOrder = null;
        }
        continue;
      }

// Daily counter reset — must happen at the top level, NOT inside the
      // `dailyTrades` guard. Original V5 trapped the reset inside the
      // guard, so once dailyTrades hit 1 it never fell back to 0 on a new
      // day and every subsequent session was silently skipped.
      if (lastDate !== barDate) {
        // Day rolled. Snapshot previous-day close + new day's open for synthetic GIFT.
        prevDayClose = prevDayLastClose;
        dayOpen = bar.open;
        dailyTrades = 0;
        lastDate = barDate;
      }
      // Track running last-close so the next day-roll captures the right value.
      prevDayLastClose = bar.close;

// 3. Evaluate Strategy Setup
      let view = null;
      let structure = null;
      if (!p.bypassRegimeGate && dailyTrades < 1 && p.simpleMode && !openTrade) {
        // SIMPLE MODE: Fresh flip detection only + no reEntries during same trend
        // Only used in non-bypass path (bypassRegimeGate takes the else-if branch below)
        view = {
          m1: m1Buffer,
          m5: agg5m.getHistory(),
          m15: agg15m.getHistory()
        };
        const fii = { ...(fiiHistory[barDate] || { sentiment: 'Neutral', ratio: 0.5 }) };
        // Phase 2/3.5/7.0: inject macro composite score so WFA mirrors live behaviour.
        // Phase 7.0 rich-mode bundles consume `dayOpen` + `prevDayClose` for synthetic
        // GIFT bias; legacy bundles ignore extra ctx fields and use fii.ratio only.
        const _macro = this.featureBundle?.compute?.({ fii, barDate, dayOpen, prevDayClose });
        if (_macro?.fiiComposite) fii.compositeScore = _macro.fiiComposite.score;
        const rec = await strategy.evaluateIncremental({ view, vwap: vwapState, smc: smcState, vix: currentVix, fii, avwap: avwap.snapshot(), futBar });
        if (rec) {
          const highs = view.m5.map(c => c.high);
          const lows = view.m5.map(c => c.low);
          const closes = view.m5.map(c => c.close);
          const st = TechnicalIndicators.Supertrend(highs, lows, closes, stP, stM);
          openTrade = { ...rec, _entryIdx: i, entryDate: barDate, _entryTrend: st?.trend };
          dailyTrades++;
        }
        continue;
      } else if (dailyTrades < 1) {
        const closed5m = agg5m.getClosed();
        if (closed5m.length < REGIME_WARMUP_BARS) { engineRejections.warmup++; continue; }

        view = { m1: m1Buffer, m5: agg5m.getHistory(), m15: agg15m.getHistory() };
        structure = this.structureDetector ? this.structureDetector.analyzeMultiTF(view) : null;

        if (p.bypassRegimeGate) {
          // VWAP CROSSOVER + EMA slope path (replaces ST-only). Literal cross of VWAP.
          // p.vwapCfg overrides: {crossLookback, targetSD, stopBuffer, emaSlope, emaSlowPeriod}
          const m5h = agg5m.getHistory();
          if (!vwapState || !vwapState.vwap) continue;

          const vwapSig = evaluateVWAPCross(m5h, vwapState, p.vwapCfg || {});
          if (!vwapSig) continue;

          const { direction, stopLevel, targetLevel } = vwapSig;
          const spot = bar.close;
          const expiry = mockOptionsChain.currentExpiry;
          const isExpiryDay = expiry && (new Date(expiry) - bar.date) / 864e5 < 1;
          const strikeParams = isExpiryDay ? { mode: 'ITM', otmOffset: 1 }
            : (this.capital >= 35000 ? { mode: 'ATM', otmOffset: 0 } : { mode: 'OTM', otmOffset: 1 });
          const optType = direction === 'BUY_CALL' ? 'CE' : 'PE';
          const selectedStrike = mockOptionsChain.selectStrike(optType, strikeParams);
          if (!selectedStrike) continue;

          const lotSize = mockOptionsChain.currentLotSize || 25;
          const maxLots = Math.floor(this.capital / (selectedStrike.price * lotSize));
          if (maxLots <= 0) continue;
          const lots = Math.max(1, Math.min(5, maxLots));

          const { premiumSL, premiumTarget } = premiumLevels(
            selectedStrike.price, spot, stopLevel, targetLevel, selectedStrike.delta
          );

          openTrade = {
            action: 'BUY', optionType: optType,
            symbol: selectedStrike.symbol, strike: selectedStrike.strike,
            premium: selectedStrike.price, entryPrice: selectedStrike.price,
            orderType: 'MARKET', lotSize, lots, quantity: lots * lotSize,
            stopLoss: premiumSL, stopLossIndex: stopLevel, target: premiumTarget,
            expiry, highWaterMark: selectedStrike.price,
            timestamp: barDateFull, setup: 'VWAP_CROSS', direction,
            _entryIdx: i, entryDate: barDate,
            _entryView: view, _entryStructure: structure
          };
          dailyTrades++;
          continue;
        }

        // Standard path: regime gate active
        if (closed5m.length < REGIME_WARMUP_BARS) { engineRejections.warmup++; continue; }

        const regimeView = regimeDetector.detect(closed5m, currentVix, 1.0);
        const directionalRegimes = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);
        if (!directionalRegimes.has(regimeView.regime)) { engineRejections.regimeChop++; continue; }

        const regimeDirection = regimeView.regime === 'TRENDING_UP' ? 'BUY_CALL' : regimeView.regime === 'TRENDING_DOWN' ? 'BUY_PUT' : null;
        const structureDirection = structure?.htf?.bias === 'BULL' ? 'BUY_CALL' : structure?.htf?.bias === 'BEAR' ? 'BUY_PUT' : null;
        const tradeDirection = regimeDirection || structureDirection;

        const hasDirection = structure?.htf?.bias && structure.htf.bias !== 'NONE';
        if (!structure || (!structure.ltf?.trigger && !hasDirection)) continue;

        const rec = await strategy.evaluateIncremental({ view, vwap: vwapState, smc: smcState, vix: currentVix, fii: mockMarketData.data.fiiBias, avwap: avwap.snapshot(), futBar, confluenceMode: p.confluenceMode, structure, zones: null });

        if (rec) {
          const hasRecDirection = rec.direction && rec.direction !== 'NEUTRAL';
          const hasRegimeDirection = regimeDirection != null;
          const shouldReject = hasRegimeDirection && hasRecDirection && rec.direction !== regimeDirection;
          if (shouldReject) { engineRejections.regimeConflict++; }
          else if (rec.orderType === 'LIMIT') { pendingOrder = { ...rec, _signalIdx: i, entryDate: barDate, _entryView: view, _entryStructure: structure }; }
          else if (hasRecDirection || !hasRegimeDirection) { openTrade = { ...rec, _entryIdx: i, entryDate: barDate, _entryView: view, _entryStructure: structure }; dailyTrades++; }
        }
      }
    }

    const metrics = this._computeMetrics(trades, capital);
    
    // Export features for XGBoost training if requested
    if (p.exportFeatures && trades.length > 0) {
      this._exportTradeFeatures(trades);
    }

    return {
      trades,
      metrics,
      rejections: {
        setup: strategy.setupDetector.rejectionCounts,
        engine: engineRejections,
      },
      diagnostics: {
        vpTotalVolume: volumeProfile.totalVolume,
        futuresMapSize: futuresMap.size,
        avwapAnchors: avwap.list(),
      },
    };
  }

  async _manageOpenTrade(t, bar, idx, trades, setOpen, qAgent, useQLearning, simpleMode = false, m5History = [], learnPatterns = false) {
    const dteNow = Math.max(0, (new Date(t.expiry) - bar.date) / 864e5);
    const liveIv = (bar.vix || 15) / 100;
    
    // SIMPLE MODE: Exit on Supertrend flip OR intraday-only (no overnight)
    if (simpleMode) {
      // Calculate age from timestamps (more accurate than index diff)
      const entryTs = t.timestamp instanceof Date ? t.timestamp : new Date(t.timestamp);
      const currentTs = bar.date instanceof Date ? bar.date : new Date(bar.date);
      const ageMinutes = Math.round((currentTs - entryTs) / 60000);  // ms to minutes
      const currentHour = currentTs.getHours();
      const currentMin = currentTs.getMinutes();
      
      // Calculate ST to check trend flip
      const highs = m5History.map(c => c.high);
      const lows = m5History.map(c => c.low);
      const closes = m5History.map(c => c.close);
      const st = m5History.length >= 60 ? TechnicalIndicators.Supertrend(highs, lows, closes, 7, 2.5) : null;
      
      // Exit conditions: trend flip OR end of day (15:10+) OR hold > 45 mins
      // Use total minutes since midnight for reliable comparison
      const totalMinutes = currentHour * 60 + currentMin;
      const isEndOfDay = totalMinutes >= 910;  // 15:10 = 15*60+10 = 910
      const isTooOld = ageMinutes > 45;
      const trendFlipped = st && t._entryTrend && st.trend !== t._entryTrend;
      
      if (trendFlipped) {
        const exitPrem = this._bsmPrice(t.optionType, bar.close, t.strike, dteNow / 365, RISK_FREE, liveIv);
        const closed = this._closeTrade(t, exitPrem, bar.date, 'trend-flip', ageMinutes);
        trades.push(closed);
        if (learnPatterns && closed.pnl > 0 && t._entryView && t._entryStructure) {
          const im = await loadInstitutionalMemory();
          if (im) im.storeTrade(closed, t._entryView, t._entryStructure);
        }
        setOpen(null);
        return;
      }
      
      if (isEndOfDay || isTooOld) {
        const exitPrem = this._bsmPrice(t.optionType, bar.close, t.strike, dteNow / 365, RISK_FREE, liveIv);
        const reason = isEndOfDay ? 'end-of-day' : 'time-exit';
        const closed = this._closeTrade(t, exitPrem, bar.date, reason, ageMinutes);
        trades.push(closed);
        if (learnPatterns && closed.pnl > 0 && t._entryView && t._entryStructure) {
          const im = await loadInstitutionalMemory();
          if (im) im.storeTrade(closed, t._entryView, t._entryStructure);
        }
        setOpen(null);
        return;
      }
      
      return;
    }
    
    // Expiry check
    if (bar.date.toISOString().split('T')[0] >= t.expiry.split('T')[0]) {
      const exitPrem = t.optionType === 'CE' ? Math.max(bar.close - t.strike, 0.05) : Math.max(t.strike - bar.close, 0.05);
      const closed = this._closeTrade(t, exitPrem, bar.date, 'expiry', idx - t._entryIdx);
      trades.push(closed);
      if (useQLearning) qAgent.learn((closed.pnl / t.totalCost) * 100, closed.exitReason, {
        highWaterMark: t.highWaterMark,
        entryPrice: t.entryPrice
      });
      if (learnPatterns && closed.pnl > 0 && t._entryView && t._entryStructure) {
        const im = await loadInstitutionalMemory();
        if (im) im.storeTrade(closed, t._entryView, t._entryStructure);
      }
      setOpen(null);
      return;
    }

    // SL/Target Check
    const spot = bar.close;
    const currentPrice = this._bsmPrice(t.optionType, spot, t.strike, dteNow / 365, RISK_FREE, liveIv);
    
    if (currentPrice > (t.highWaterMark || 0)) t.highWaterMark = currentPrice;
    applyBreakevenShield(t, currentPrice);
    // Phase 6.0 WS4 — Profit-lock shield (10% peak → 5% floor + tight trail)
    if (defaultConfigV5.profitLock?.enabled !== false) {
      applyProfitLockShield(t, currentPrice, {
        lockAtPct: defaultConfigV5.profitLock?.lockAtPct ?? 10,
        trailPct: defaultConfigV5.profitLock?.trailPct ?? 5,
      });
    }

    // Phase 9.1 — Partial exit: when peak profit ≥ threshold and lots ≥ 2,
    // close ceil(qty/2) lots now at current price and tighten trail on remaining.
    let partialFired = false;
    if (defaultConfigV5.partialExit?.enabled !== false) {
      const partialResult = applyPartialExit(t, currentPrice, {
        profitThresholdPct: defaultConfigV5.partialExit?.profitThresholdPct ?? 15,
        partialFraction: defaultConfigV5.partialExit?.partialFraction ?? 0.5,
        tightenTrailToPct: defaultConfigV5.partialExit?.tightenTrailToPct ?? 5,
      });
      if (partialResult?.activated) {
        const { primary, secondary } = partitionTrade(t, partialResult.partialLots, currentPrice, 'partial-exit');
        const closed = this._closeTrade(t, currentPrice, bar.date, 'partial-exit', idx - t._entryIdx);
        closed.lots = partialResult.partialLots;
        closed.quantity = partialResult.partialLots * (t.lotSize || 1);
        closed.pnl = +((currentPrice - t.entryPrice) * closed.quantity).toFixed(2);
        closed.pnlPct = +((((currentPrice - t.entryPrice) / t.entryPrice) * 100)).toFixed(2);
        trades.push(closed);
        Object.assign(t, primary);
        t._partialExitCompleted = true;
        t._partialExitLots = partialResult.partialLots;
        partialFired = true;
        t.highWaterMark = currentPrice;
      }
    }

    let exit = evaluateExit(t, { worst: currentPrice, best: currentPrice, spotWorst: spot, spotBest: spot, ageMinutes: idx - t._entryIdx, currentTime: bar.date });
    
    // Q-Learning Override
    if (useQLearning && !exit) {
      const qAction = qAgent.act(t, { 
        worst: currentPrice, 
        best: currentPrice, 
        ageMinutes: idx - t._entryIdx, 
        currentVix: bar.vix || 15 
      });
      if (qAction === 'EXIT') {
        exit = { exitPrice: currentPrice, reason: 'q-learning-exit' };
      } else if (qAction === 'TIGHTEN') {
        // Aggressively tighten trail
        t.trailingActivationPct = Math.min(t.trailingActivationPct || 25, 5);
        t.trailingStopPct = Math.min(t.trailingStopPct || 15, 5);
      }
    }

    if (exit) {
        const closed = this._closeTrade(t, exit.exitPrice, bar.date, exit.reason, idx - t._entryIdx);
        trades.push(closed);
        // RL hook: update policy based on realised PnL if incremental learning enabled
        if (learnPatterns) {
          const RLAgent = require('../analytics/rl_agent');
          if (!global.__rlAgent) global.__rlAgent = new RLAgent();
          const stateVector = [closed.pnl, closed.duration];
          global.__rlAgent.update(stateVector, closed.pnl);
          const delta = global.__rlAgent.computeAction(stateVector);
          const adj = Math.round(delta);
          if (adj !== 0) {
            const cfgPath = 'config/strategies.json';
            const fs = require('fs');
            const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
            if (cfg.indicators && cfg.indicators.supertrend) {
              cfg.indicators.supertrend.period = Math.max(5, Math.min(20, (cfg.indicators.supertrend.period || 7) + adj));
              fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
              console.log('[RL] Adjusted supertrend period to', cfg.indicators.supertrend.period);
            }
          }
        }
        if (useQLearning) qAgent.learn((closed.pnl / t.totalCost) * 100, closed.exitReason, {
          highWaterMark: t.highWaterMark,
          entryPrice: t.entryPrice
        });

      // Note: Pinecone integration disabled - lazy-load if needed

      setOpen(null);
    }
  }

  _getSkewedIv(type, spot, strike, baseIv) {
    const moneyness = spot > 0 ? (strike - spot) / spot : 0;
    let skewMultiplier = 1.0;
    
    // Smile adjustment: quadratic penalty based on distance from ATM (moneyness)
    skewMultiplier += 2.0 * Math.pow(moneyness, 2); 
    
    // Put skew adjustment: shift IV upward for PE, especially OTM/ATM PE
    if (type === 'PE') {
      skewMultiplier += 0.15; // PE trades at ~15% higher base IV
      if (moneyness < 0) {
        // OTM Put has even higher skew
        skewMultiplier += Math.abs(moneyness) * 0.5;
      }
    } else {
      // CE skew adjustment: OTM calls often have lower IV than ATM due to call skew
      if (moneyness > 0) {
        skewMultiplier -= moneyness * 0.2;
      }
    }
    
    // Clamp skew multiplier to reasonable limits [0.8, 1.8] to prevent extreme/unphysical values
    skewMultiplier = Math.max(0.8, Math.min(1.8, skewMultiplier));
    return baseIv * skewMultiplier;
  }

  _mockSelectStrike(type, criteria, market) {
    const spot = market.data.niftySpot;
    const atm = Math.round(spot / 50) * 50;
    const { mode = 'OTM', otmOffset = 1 } = criteria;
    let strike = mode === 'ATM' ? atm : (mode === 'OTM' ? (type === 'CE' ? atm + otmOffset * 50 : atm - otmOffset * 50) : (type === 'CE' ? atm - otmOffset * 50 : atm + otmOffset * 50));
    
    const T = Math.max(0.02, (new Date(market.data.currentExpiry) - new Date(market.data.timestamp)) / 864e5) / 365;
    const baseIv = market.data.indiaVIX / 100;
    const skewedIv = this._getSkewedIv(type, spot, strike, baseIv);
    const p = bsmPrice(type, spot, strike, T, RISK_FREE, skewedIv);
    
    return {
      symbol: `NIFTY_V5_${type}_${strike}`,
      strike,
      price: Math.max(p || 0, 0.05),
      delta: bsmDelta(type, spot, strike, T, RISK_FREE, skewedIv) || 0.5,
      expiry: market.data.currentExpiry
    };
  }

  _bsmPrice(t, s, k, T, r, v) {
    const skewedIv = this._getSkewedIv(t, s, k, v);
    const p = bsmPrice(t, s, k, T, r, skewedIv);
    return Number.isFinite(p) ? Math.max(p, 0.05) : 0.05;
  }

  async _fetchCandles(interval, from, to) {
    if (!GLOBAL_WFA_CACHE.spot) {
      const p = path.resolve(`data_bank/historical/nifty_spot_minute_wfa.json`);
      GLOBAL_WFA_CACHE.spot = JSON.parse(readFileSync(p, 'utf8')).candles;
    }

    return GLOBAL_WFA_CACHE.spot
      .filter(c => {
        const d = c.date.split('T')[0];
        return (!from || d >= from) && (!to || d <= to);
      })
      .map(c => ({ ...c, date: new Date(c.date) }));
  }

  _loadVix(interval) {
    if (GLOBAL_WFA_CACHE.vix) return GLOBAL_WFA_CACHE.vix;

    const p = path.resolve(`data_bank/historical/india_vix_minute_wfa.json`);
    const map = new Map();
    if (existsSync(p)) {
      const data = JSON.parse(readFileSync(p, 'utf8')).candles;
      data.forEach(c => map.set(c.date, c.close));
    }
    GLOBAL_WFA_CACHE.vix = map;
    return map;
  }

  _loadFutures() {
    if (GLOBAL_WFA_CACHE.futures) return GLOBAL_WFA_CACHE.futures;

    const p = this._futuresPath || path.resolve(`data_bank/historical/nifty_fut_continuous_minute_wfa.json`);
    const map = new Map();
    if (!existsSync(p)) return map;
    const data = JSON.parse(readFileSync(p, 'utf8')).candles;
    for (const c of data) {
      const iso = new Date(c.date).toISOString();
      map.set(iso, {
        date: new Date(c.date),
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume || 0,
        oi: c.oi || 0,
      });
    }
    GLOBAL_WFA_CACHE.futures = map;
    return map;
  }

  _loadFii() {
    if (GLOBAL_WFA_CACHE.fii) return GLOBAL_WFA_CACHE.fii;
    const p = path.resolve(`data_bank/historical/fii_historical.json`);
    const data = existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
    GLOBAL_WFA_CACHE.fii = data;
    return data;
  }

  _closeTrade(open, exitPrice, exitDate, exitReason, duration) {
    // Calculate duration from timestamps if idx not available
    const ageMinutes = duration ?? (open.timestamp && exitDate 
      ? Math.round((new Date(exitDate) - new Date(open.timestamp)) / 60000)
      : 0);
    // Bid-ask spread paid on the way in and out, and the full Zerodha rate card. The old
    // flat ₹20 and 0.05% understated the cost of a one-lot trade by roughly four times.
    const spread = (open.entryPrice + exitPrice) * SPREAD_PCT_PER_SIDE / 100;
    const effectiveExit = exitPrice - spread;
    
    const rawPnl = +((exitPrice - open.entryPrice) * open.quantity).toFixed(2);
    const slippagePaid = +(spread * open.quantity).toFixed(2);
    const chargesPaid = optionRoundTripCharges(open.entryPrice, exitPrice, open.quantity);
    const netPnl = +(rawPnl - slippagePaid - chargesPaid).toFixed(2);

    return { 
      ...open, 
      exitPrice: effectiveExit, 
      exitDate, 
      exitReason, 
      rawPnl,
      slippagePaid,
      chargesPaid,
      pnl: netPnl, 
      duration: ageMinutes 
    };
  }

  _computeMetrics(trades, capital) {
    if (!trades.length) return { totalTrades: 0, totalPnl: 0 };
    const wins = trades.filter(t => t.pnl > 0);
    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const totalRawPnl = trades.reduce((s, t) => s + (t.rawPnl || t.pnl || 0), 0);
    const totalSlippage = trades.reduce((s, t) => s + (t.slippagePaid || 0), 0);
    const totalCharges = trades.reduce((s, t) => s + (t.chargesPaid || 0), 0);
    return {
      totalTrades: trades.length,
      winRate: (wins.length / trades.length) * 100,
      totalPnl,
      totalRawPnl,
      totalSlippage,
      totalCharges,
      returnPct: (totalPnl / capital) * 100
    };
  }

  _exportTradeFeatures(trades) {
    const dataset = trades.map(t => ({
      timestamp: t.timestamp,
      setup: t.setup,
      direction: t.direction,
      vix: t.vixAtEntry,
      pcr: t.pcr,
      fii: t.fiiBias?.ratio || 0.5,
      delta: t.delta,
      iv: t.iv,
      premium: t.premium,
      timeOfDay: new Date(t.timestamp).getUTCHours() * 60 + new Date(t.timestamp).getUTCMinutes(),
      isWin: t.pnl > 0 ? 1 : 0,
      pnl: t.pnl
    }));
    
    const filePath = path.resolve('data_bank/training_data_xgboost.json');
    let existing = [];
    if (existsSync(filePath)) {
      try { existing = JSON.parse(readFileSync(filePath, 'utf8')); } catch (e) {}
    }
    const combined = [...existing, ...dataset];
    writeFileSync(filePath, JSON.stringify(combined, null, 2));
    log.info(`Exported ${dataset.length} trade features to ${filePath}. Total pool: ${combined.length}`);
  }

  /**
   * Generates macro context for a specific minute based on daily/weekly history
   */
  _getDailyContext(dateStr, dailyData) {
    const barDate = dateStr.split('T')[0];
    
    // Find previous day's candle
    const dayIdx = dailyData.findIndex(d => d.date >= barDate);
    if (dayIdx <= 0) return null;
    
    const prevDay = dailyData[dayIdx - 1];
    
    // Calculate Traditional Pivots (Standard Institutional Levels)
    const p = (prevDay.high + prevDay.low + prevDay.close) / 3;
    const r1 = (2 * p) - prevDay.low;
    const s1 = (2 * p) - prevDay.high;
    
    return {
      pdh: prevDay.high,
      pdl: prevDay.low,
      pdc: prevDay.close,
      pivot: p,
      r1,
      s1,
      trend: prevDay.close > dailyData[dayIdx - 2]?.close ? 'BULLISH' : 'BEARISH'
    };
  }

  static async precomputeState(minuteData, vixHistory, fiiHistory, dailyData, p = {}) {
    const agg5m = new TimeframeAggregator(5, 225);
    const agg15m = new TimeframeAggregator(15, 225);
    const vwap = new VWAPEngine();
    const smc = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
    const volumeProfile = new VolumeProfile(0.5);
    const avwap = new AVWAPEngine();
    const regimeDetector = new RegimeDetectorV2();
    const structureDetector = new StructureDetector();

    const states = [];
    let curDayDate = null;
    let curDayHigh = -Infinity, curDayLow = Infinity;
    let prevDayHigh = null, prevDayLow = null;
    let lastStTrend = null;
    // Day-level levels for momentum setups (ORB, prev-day breakout) + intraday VWAP.
    let orHigh = -Infinity, orLow = Infinity, dayPV = 0, dayVV = 0;
    
    // Track daily open and previous-day close for synthetic GIFT calculation
    let prevDayClose = null;
    let prevDayLastClose = null;
    let dayOpen = null;

    for (let i = 0; i < minuteData.length; i++) {
      const bar = minuteData[i];
      const barDate = bar.date.toISOString().split('T')[0];
      const barDateFull = bar.date.toISOString();

      // Day rollover: previous day's full high/low become PDH/PDL; reset OR + VWAP accumulators.
      if (curDayDate !== barDate) {
        if (curDayDate !== null) {
          prevDayHigh = curDayHigh;
          prevDayLow = curDayLow;
          prevDayClose = prevDayLastClose;
        }
        curDayDate = barDate;
        curDayHigh = -Infinity;
        curDayLow = Infinity;
        orHigh = -Infinity;
        orLow = Infinity;
        dayPV = 0;
        dayVV = 0;
        dayOpen = bar.open;
      }
      curDayHigh = Math.max(curDayHigh, bar.high);
      curDayLow = Math.min(curDayLow, bar.low);
      prevDayLastClose = bar.close;

      // 1-min data is IST-frame (09:15 = minute 555); opening range = first 15 min.
      const minsIST = bar.date.getUTCHours() * 60 + bar.date.getUTCMinutes();
      if (minsIST >= 555 && minsIST <= 570) { orHigh = Math.max(orHigh, bar.high); orLow = Math.min(orLow, bar.low); }
      const _v = bar.volume || 1; dayPV += ((bar.high + bar.low + bar.close) / 3) * _v; dayVV += _v;
      const vwapVal = dayVV > 0 ? dayPV / dayVV : bar.close;

      let currentVix = 15;
      if (vixHistory instanceof Map) {
        currentVix = vixHistory.get(barDateFull) || vixHistory.get(barDate) || 15;
      } else {
        currentVix = vixHistory[barDateFull] || vixHistory[barDate] || 15;
      }

      const c5m = agg5m.update(bar);
      const c15m = agg15m.update(bar);
      const vwapState = vwap.update(bar);
      const smcState = smc.addCandle(bar);

      const dayCtx = this._getDailyContext ? this._getDailyContext(barDateFull, dailyData) : null;

      // Decoouple from aggregators: slice history to eliminate leaks and look-ahead bias.
      const m5Snapshot = agg5m.getHistory().slice(-100);
      const m15Snapshot = agg15m.getHistory().slice(-100);
      const view = {
        m1: minuteData.slice(Math.max(0, i - 60), i + 1),
        m5: m5Snapshot,
        m15: m15Snapshot
      };
      const structure = structureDetector.analyzeMultiTF(view);

      const m5History = agg5m.getHistory();
      let stTrend = null, stLowerBand = null, stUpperBand = null;
      if (m5History.length >= 75) {
        const recent = m5History.slice(-75);
        const st = TechnicalIndicators.Supertrend(
          recent.map(c => c.high), recent.map(c => c.low), recent.map(c => c.close), 7, 2.5
        );
        if (st) {
          stTrend = st.trend;
          stLowerBand = st.lowerBand;
          stUpperBand = st.upperBand;
        }
      }

      let regime = null, regimeFeatures = null;
      if (m5History.length >= 50) {
        const regimeView = regimeDetector.detect(m5History, currentVix, 1.0);
        regime = regimeView.regime;
        regimeFeatures = {
          adx: regimeView.features?.adx ?? 0,
          emaSlope: regimeView.features?.emaSlope ?? 0,
          confidence: regimeView.confidence ?? 0
        };
      }

      // Point-in-time m5 tail snapshot for Path B range-reversion. NOTE: view.m5 is a
      // live getter over the shared aggregator, so by the time the run loop reads it
      // it returns the FINAL history (look-ahead). Snapshot values here instead.
      const m5Tail = m5History.slice(-40).map(c => ({ high: c.high, low: c.low, close: c.close }));

      const state = {
        bar,
        vwapState,
        smcState,
        avwapSnapshot: avwap.snapshot(),
        view,
        structure,
        vix: currentVix,
        fii: (() => {
          const fii = { ...(fiiHistory[barDate] || { sentiment: 'Neutral', ratio: 0.5 }) };
          if (p.featureBundle) {
            const _macro = p.featureBundle.compute({ fii, barDate, dayOpen, prevDayClose });
            if (_macro?.fiiComposite) fii.compositeScore = _macro.fiiComposite.score;
          }
          return fii;
        })(),
        macro: dayCtx,
        idx: i,
        stTrend,
        stLowerBand,
        stUpperBand,
        stFlipped: lastStTrend !== null && stTrend !== null && stTrend !== lastStTrend,
        regime,
        regimeFeatures,
        m5Tail,
        // Momentum-setup context (Path D): intraday VWAP, opening range, prev-day levels.
        minsIST,
        vwapVal,
        orHigh: Number.isFinite(orHigh) ? orHigh : null,
        orLow: Number.isFinite(orLow) ? orLow : null,
        pdh: prevDayHigh,
        pdl: prevDayLow
      };
      states.push(state);

      if (stTrend) lastStTrend = stTrend;
    }

    const triggerIndices = [];
    const hasTrendCont = p.trendContinuation === true;
    const hasRangeRev = p.rangeReversion === true;
    const hasOrb = p.orb === true;
    const trendCfg = p.trendContCfg || {};
    const rrCfg = p.rangeReversionCfg || {};
    const orbCfg = p.orbCfg || {};

    for (let k = 0; k < states.length; k++) {
      const state = states[k];
      const prev = states[k - 1] || {};
      let isTrigger = false;

      if (state.structure?.ltf?.trigger) {
        isTrigger = true;
      } else if (hasRangeRev && state.regime === 'RANGE') {
        const rr = evaluateRangeReversion(state.m5Tail || [], state.bar.close, rrCfg);
        if (rr) isTrigger = true;
      } else if (hasTrendCont && (state.regime === 'TRENDING_UP' || state.regime === 'TRENDING_DOWN')) {
        const atrAbs = atrFromTail(state.m5Tail);
        const tc = evaluateTrendContinuation({
          regime: state.regime, spot: state.bar.close, prevClose: prev.bar?.close,
          vwap: state.vwapVal, prevVwap: prev.vwapVal, pdh: state.pdh, atrAbs
        }, trendCfg);
        if (tc) isTrigger = true;
      } else if (hasOrb) {
        const atrAbs = atrFromTail(state.m5Tail);
        const orb = evaluateORB({
          spot: state.bar.close, prevClose: prev.bar?.close,
          orh: state.orHigh, orl: state.orLow, mins: state.minsIST, atrAbs
        }, orbCfg);
        if (orb) isTrigger = true;
      }

      if (isTrigger) triggerIndices.push(k);
    }
    states.triggerIndices = triggerIndices;

    return states;
  }

  async _runWithPrecomputed(candles, p) {
    const { capital = 100000, weeklyExpiry = 'Thursday', preComputedStates } = p;
    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;
    const trades = [];
    let openTrade = null;
    let pendingOrder = null;
    let dailyTrades = 0;
    let lastDate = null;
    const qAgent = new QLearningAgent();
    const engineRejections = { warmup: 0, regimeChop: 0, regimeConflict: 0, daily: 0, dte: 0, setup: 0 };
    const regimeDetector = new RegimeDetectorV2();

    const mockMarketData = { data: { niftySpot: 0, indiaVIX: 15, timestamp: '', fiiBias: null, smc: null } };
    const mockOptionsChain = {
      currentExpiry: null,
      currentLotSize: LOT_SIZE,
      getPCR: () => 1.0,
      selectStrike: (type, criteria) => this._mockSelectStrike(type, criteria, mockMarketData)
    };

    const strategy = new this.StrategyClass(mockOptionsChain, mockMarketData, p.customConfig);
    strategy.capital = capital;
    strategy.backtestMode = true;
    const bypassMode = p.bypassRegimeGate;
    // simpleMode independent of bypassRegimeGate — allows --simple WFA without killing regime gate
    const effectiveSimpleMode = p.simpleMode === true || (bypassMode && p.simpleMode !== false);
    strategy.cfg = { ...(strategy.cfg || {}), simpleMode: effectiveSimpleMode };

    const triggerIndices = p.preComputedStates.triggerIndices || [];
    let nextTriggerPtr = 0;
    let lastSimpleSignal = null;

    // Path D: shared option-trade builder for momentum setups (trend-continuation, ORB).
    // Mirrors the bypass/range path: ATM/OTM strike, delta-derived premium SL, asymmetric
    // premium target, small lots + loss cap, and a relaxed breakeven so winners can run.
    const buildMomTrade = (rec, bar, idx, barDate, expiry, cfg = {}) => {
      const strikeParams = capital >= 35000 ? { mode: 'ATM', otmOffset: 0 } : { mode: 'OTM', otmOffset: 1 };
      const sel = mockOptionsChain.selectStrike(rec.optionType, strikeParams);
      if (!sel || !(sel.price > 0)) return null;
      const lotSize = mockOptionsChain.currentLotSize || 25;
      const maxLots = Math.floor(capital / (sel.price * lotSize));
      if (maxLots <= 0) return null;
      const lots = Math.max(1, Math.min(cfg.maxLots ?? 3, maxLots));
      const absDelta = Math.abs(sel.delta) || 0.5;
      const slPts = Math.abs(bar.close - rec.stopLossIndex);
      const tgtPts = Math.abs(rec.targetIndex - bar.close);
      let premiumSL = +(sel.price - slPts * absDelta).toFixed(2);
      if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(sel.price * 0.6).toFixed(2);
      const premiumTarget = +(sel.price + tgtPts * absDelta).toFixed(2);
      return {
        action: 'BUY', optionType: rec.optionType, symbol: sel.symbol, strike: sel.strike,
        premium: sel.price, entryPrice: sel.price, orderType: 'MARKET', lotSize, lots, quantity: lots * lotSize,
        stopLoss: premiumSL, stopLossIndex: rec.stopLossIndex, target: premiumTarget,
        maxPremiumLossPct: cfg.maxPremiumLossPct ?? 35,
        breakevenActivationPct: cfg.breakevenActivationPct ?? 12, // let winners run (B3 lever)
        expiry, highWaterMark: sel.price, timestamp: bar.date.toISOString(),
        setup: rec.setup, direction: rec.direction, momentum: { reason: rec.reason },
        _entryIdx: idx, entryDate: barDate
      };
    };

    for (let i = 0; i < preComputedStates.length; i++) {
      const state = preComputedStates[i];

      // TRIGGER-HOPPING: Skip idle bars if no trade is open
      if (!bypassMode && !openTrade && i < (triggerIndices[nextTriggerPtr] || 999999)) {
        i = (triggerIndices[nextTriggerPtr] || preComputedStates.length) - 1;
        continue;
      }
      if (!bypassMode && i === triggerIndices[nextTriggerPtr]) nextTriggerPtr++;

      const { bar, vwapState, smcState, avwapSnapshot, view, structure, zones, vix, fii, futBar, idx } = state;
      const barDate = bar.date.toISOString().split('T')[0];

      mockMarketData.data.niftySpot = bar.close;
      mockMarketData.data.indiaVIX = vix;
      mockMarketData.data.timestamp = bar.date.toISOString();
      mockMarketData.data.fiiBias = fii;
      mockMarketData.data.smc = smcState;
      const expiry = getNextWeeklyExpiry(bar.date, targetDayNum).toISOString();
      mockMarketData.data.currentExpiry = expiry;
      mockOptionsChain.currentExpiry = expiry;

      const tMin = bar.date.getUTCHours() * 60 + bar.date.getUTCMinutes();
      if (tMin < 570 || tMin >= 915) continue;

      if (openTrade) {
        // For precomputed, we need to pass m5 history. Get from view if available
        const m5History = view?.m5 || [];
        await this._manageOpenTrade(openTrade, bar, idx, trades, (t) => openTrade = t, qAgent, p.useQLearning, p.simpleMode, m5History);
        if (!openTrade) continue;
      }

      if (pendingOrder) {
        if (pendingOrder.optionType === 'CE' ? bar.low <= pendingOrder.limitPriceSpot : bar.high >= pendingOrder.limitPriceSpot) {
          openTrade = { ...pendingOrder, _entryIdx: idx, entryDate: barDate };
          pendingOrder = null;
          dailyTrades++;
        } else if (idx - pendingOrder._signalIdx > 15) {
          pendingOrder = null;
        }
        continue;
      }

      if (lastDate !== barDate) { dailyTrades = 0; lastDate = barDate; }

if (dailyTrades < 1) {
        if (p.bypassRegimeGate) {
          if (!state.stFlipped) continue;

          const spot = bar.close;
          const direction = state.stTrend === 'UP' ? 'BUY_CALL' : 'BUY_PUT';
          const stopLossIndex = state.stTrend === 'UP' ? state.stLowerBand : state.stUpperBand;

          const expiry = mockOptionsChain.currentExpiry;
          const isExpiryDay = expiry && (new Date(expiry) - bar.date) / 864e5 < 1;
          const strikeParams = isExpiryDay ? { mode: 'ITM', otmOffset: 1 }
            : (capital >= 35000 ? { mode: 'ATM', otmOffset: 0 } : { mode: 'OTM', otmOffset: 1 });
          const selectedStrike = mockOptionsChain.selectStrike(direction === 'BUY_CALL' ? 'CE' : 'PE', {
            mode: strikeParams.mode, otmOffset: strikeParams.otmOffset
          });
          if (!selectedStrike) { engineRejections.dte++; continue; }

          const lotSize = mockOptionsChain.currentLotSize || 25;
          const maxLots = Math.floor(capital / (selectedStrike.price * lotSize));
          if (maxLots <= 0) { engineRejections.dte++; continue; }
          const lots = Math.max(1, Math.min(5, maxLots));
          const slIdxPts = Math.abs(spot - stopLossIndex);
          const absDelta = Math.abs(selectedStrike.delta);
          let premiumSL = +(selectedStrike.price - slIdxPts * absDelta).toFixed(2);
          if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.5).toFixed(2);

          openTrade = {
            action: 'BUY', optionType: direction === 'BUY_CALL' ? 'CE' : 'PE',
            symbol: selectedStrike.symbol, strike: selectedStrike.strike,
            premium: selectedStrike.price, entryPrice: selectedStrike.price,
            orderType: 'MARKET', lotSize, lots, quantity: lots * lotSize,
            stopLoss: premiumSL, stopLossIndex, target: 0,
            expiry, highWaterMark: selectedStrike.price,
            timestamp: bar.date.toISOString(), setup: 'SUPERTREND_ONLY', direction,
            _entryIdx: idx, entryDate: barDate, _entryTrend: state.stTrend
          };
          dailyTrades++;
          continue;
        }

        // Standard path: regime gate active — use pre-computed regime (no lag)
        if (openTrade) continue;
        const regimeView = state.regime
          ? { regime: state.regime, features: state.regimeFeatures }
          : { regime: 'RANGE', features: null };

        // Path B — RANGE-regime buy-side fade (regime-routed ensemble).
        // Opt-in via p.rangeReversion; default off preserves all prior baselines.
        if (p.rangeReversion && regimeView.regime === 'RANGE') {
          const rrCfg = p.rangeReversionCfg || {};
          const rr = evaluateRangeReversion(state.m5Tail || [], bar.close, rrCfg);
          if (rr) {
            const strikeParams = capital >= 35000 ? { mode: 'ATM', otmOffset: 0 } : { mode: 'OTM', otmOffset: 1 };
            const selectedStrike = mockOptionsChain.selectStrike(rr.optionType, strikeParams);
            if (selectedStrike && selectedStrike.price > 0) {
              const lotSize = mockOptionsChain.currentLotSize || 25;
              const maxLots = Math.floor(capital / (selectedStrike.price * lotSize));
              if (maxLots > 0) {
                // B2 loss-control: fades are lower-conviction → cap lots small (default 2)
                // and cap premium loss tighter than the global 20% via rule-0 (default 30%).
                const lotCap = rrCfg.maxLots ?? 2;
                const lots = Math.max(1, Math.min(lotCap, maxLots));
                const absDelta = Math.abs(selectedStrike.delta) || 0.5;
                const slPts = Math.abs(bar.close - rr.stopLossIndex);
                const tgtPts = Math.abs(rr.targetIndex - bar.close);
                let premiumSL = +(selectedStrike.price - slPts * absDelta).toFixed(2);
                if (!Number.isFinite(premiumSL) || premiumSL < 1) premiumSL = +(selectedStrike.price * 0.6).toFixed(2);
                const premiumTarget = +(selectedStrike.price + tgtPts * absDelta).toFixed(2);
                openTrade = {
                  action: 'BUY', optionType: rr.optionType,
                  symbol: selectedStrike.symbol, strike: selectedStrike.strike,
                  premium: selectedStrike.price, entryPrice: selectedStrike.price,
                  orderType: 'MARKET', lotSize, lots, quantity: lots * lotSize,
                  stopLoss: premiumSL, stopLossIndex: rr.stopLossIndex, target: premiumTarget,
                  maxPremiumLossPct: rrCfg.maxPremiumLossPct ?? 30,
                  expiry, highWaterMark: selectedStrike.price,
                  timestamp: bar.date.toISOString(), setup: 'RANGE_REVERSION', direction: rr.direction,
                  rangeReversion: { rr: rr.rr, rsi: rr.rsi, reason: rr.reason },
                  _entryIdx: idx, entryDate: barDate, _entryView: view, _entryStructure: structure
                };
                dailyTrades++;
                continue;
              }
            }
          }
          // RANGE but no tradable edge → fall through to regimeChop accounting below
        }

        // Path D — trend-continuation (data-backed edge): VWAP-loss short in downtrends,
        // prev-day-high break long in uptrends. Opt-in via p.trendContinuation (default off).
        if (p.trendContinuation && (regimeView.regime === 'TRENDING_UP' || regimeView.regime === 'TRENDING_DOWN')) {
          const prev = preComputedStates[i - 1] || {};
          const atrAbs = atrFromTail(state.m5Tail);
          const tc = evaluateTrendContinuation({
            regime: regimeView.regime, spot: bar.close, prevClose: prev.bar?.close,
            vwap: state.vwapVal, prevVwap: prev.vwapVal, pdh: state.pdh, atrAbs
          }, p.trendContCfg);
          if (tc) {
            const t = buildMomTrade(tc, bar, idx, barDate, expiry, p.trendContCfg);
            if (t) { openTrade = { ...t, _entryView: view, _entryStructure: structure }; dailyTrades++; continue; }
          }
        }

        // Path D — ORB baseline (probe showed ~0 edge; kept for head-to-head WFA). Opt-in.
        if (p.orb) {
          const prev = preComputedStates[i - 1] || {};
          const atrAbs = atrFromTail(state.m5Tail);
          const orb = evaluateORB({
            spot: bar.close, prevClose: prev.bar?.close,
            orh: state.orHigh, orl: state.orLow, mins: state.minsIST, atrAbs
          }, p.orbCfg);
          if (orb) {
            const t = buildMomTrade(orb, bar, idx, barDate, expiry, p.orbCfg);
            if (t) { openTrade = { ...t, _entryView: view, _entryStructure: structure }; dailyTrades++; continue; }
          }
        }

        const directionalRegimes = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);
        const isDirectional = directionalRegimes.has(regimeView.regime);
        if (!isDirectional) { engineRejections.regimeChop++; continue; }
        const regimeDirection = regimeView.regime === 'TRENDING_UP' ? 'BUY_CALL' : regimeView.regime === 'TRENDING_DOWN' ? 'BUY_PUT' : null;
        const structureDirection = structure?.htf?.bias === 'BULL' ? 'BUY_CALL' : structure?.htf?.bias === 'BEAR' ? 'BUY_PUT' : null;
        const tradeDirection = regimeDirection || structureDirection;
        const hasDirection = structure?.htf?.bias && structure.htf.bias !== 'NONE';
        if (!structure || (!structure.ltf?.trigger && !hasDirection)) continue;
        const rec = strategy.evaluateIncrementalSync({
          view, vwap: vwapState, smc: smcState, vix, fii, avwap: avwapSnapshot, futBar, confluenceMode: p.confluenceMode, structure, zones
        });
        if (!rec || rec.setup === null || rec.setup === undefined) {
          engineRejections.setup++;
          continue;
        }
        const hasRecDirection = rec.direction && rec.direction !== 'NEUTRAL';
        const hasRegimeDirection = regimeDirection != null;
        const shouldReject = hasRegimeDirection && hasRecDirection && rec.direction !== regimeDirection;
        if (shouldReject) { engineRejections.regimeConflict++; }
        else if (rec.orderType === 'LIMIT') { pendingOrder = { ...rec, _signalIdx: idx, entryDate: barDate, _entryView: view, _entryStructure: structure }; }
        else if (hasRecDirection || !hasRegimeDirection) { openTrade = { ...rec, _entryIdx: idx, entryDate: barDate, _entryView: view, _entryStructure: structure }; dailyTrades++; }
      }
      }

    return {
      trades,
      metrics: this._computeMetrics(trades, capital),
      rejections: { setup: strategy.setupDetector.rejectionCounts, engine: engineRejections },
      diagnostics: { precomputed: true }
    };
  }
}
