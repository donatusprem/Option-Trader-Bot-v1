/**
 * Backtest Engine v5 — High-performance incremental simulation.
 * Optimized for large (4-year+) datasets and million-bar grid searches.
 */

import { bsmPrice, bsmDelta } from '../utils/math.js';
import { getNextWeeklyExpiry, DAY_MAP } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield } from '../execution/exit-rules.js';
import { createLogger, setLogSilent } from '../utils/logger.js';
import { TimeframeAggregator } from './aggregator.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { AVWAPEngine } from '../indicators/avwap.js';
import { SMCEngineIncremental } from '../indicators/smc-incremental.js';
import VolumeProfile from './volume-profile.js';
import RegimeDetector from './regime-detector.js';
import QLearningAgent from './q-learning-agent.js';
import { readFileSync, existsSync } from 'fs';
import path from 'path';

const log = createLogger('Backtest-v5');
const RISK_FREE = 0.065;
const LOT_SIZE = 75; // Nifty default

// Mirrors directional.js TRENDING_REGIMES so V5 enforces the same regime gate
// production runs through evaluate(). evaluateIncremental skips that gate, so
// we apply it from the engine to keep WFA results comparable to the old engine.
const TRENDING_REGIMES = new Set(['TRENDING_UP', 'TRENDING_DOWN', 'BREAKOUT']);

// 1m buffer needs ≥ 60 to satisfy directional.evaluate's minimum and feed the
// LTF trigger detector with enough history to spot engulfs / pins / micro-BoS.
const M1_BUFFER_SIZE = 60;
// Regime detector requires ≥ 50 candles of context. Match that on the 5m TF.
const REGIME_WARMUP_BARS = 50;

export class BacktestEngineV5 {
  constructor(kite, StrategyClass) {
    this.kite = kite;
    this.StrategyClass = StrategyClass;
  }

  async run(p) {
    const { fromDate, toDate, interval = 'minute', capital = 100000, weeklyExpiry = 'Thursday' } = p;
    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;

    log.info(`🚀 Starting Optimized Backtest (v5): ${fromDate} to ${toDate}`);
    const candles = await this._fetchCandles(interval, fromDate, toDate);
    if (!candles.length) throw new Error("No candles found");

    // Initialize stateful components
    const agg5m = new TimeframeAggregator(5);
    const agg15m = new TimeframeAggregator(15);
    const vwap = new VWAPEngine();
    const smc = new SMCEngineIncremental({ swingLength: 1, fvgMinSize: 5 });
    const volumeProfile = new VolumeProfile(0.5);
    const avwap = new AVWAPEngine();
    const regimeDetector = new RegimeDetector();
    const qAgent = new QLearningAgent();

    // Engine-level rejection counters mirror the strategy's setupDetector buckets
    // so WFA can attribute losses to gate type without monkey-patching the strategy.
    const engineRejections = { warmup: 0, regimeChop: 0, regimeConflict: 0, daily: 0, dte: 0 };
    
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
        this._manageOpenTrade(openTrade, bar, i, trades, (t) => openTrade = t, qAgent, p.useQLearning);
        if (!openTrade) continue; // Trade closed
      }

      // 2. Manage Pending Order
      if (pendingOrder) {
        if (pendingOrder.optionType === 'CE' ? bar.low <= pendingOrder.limitPriceSpot : bar.high >= pendingOrder.limitPriceSpot) {
          openTrade = { ...pendingOrder, _entryIdx: i, entryDate: barDate };
          pendingOrder = null;
          dailyTrades++;
        } else if (i - pendingOrder._signalIdx > 15) {
          pendingOrder = null;
        }
        continue;
      }

      // Daily counter reset — must happen at the top level, NOT inside the
      // `dailyTrades < 1` guard. Original V5 trapped the reset inside the
      // guard, so once dailyTrades hit 1 it never fell back to 0 on a new
      // day and every subsequent session was silently skipped.
      if (lastDate !== barDate) { dailyTrades = 0; lastDate = barDate; }

      // 3. Evaluate Strategy Setup
      if (dailyTrades < 1) {
        // ── Engine-level regime gate ─────────────────────────────────
        // Old engine ran strategy.evaluate() which applies the regime gate
        // internally. evaluateIncremental skips it. We mirror the gate at
        // the engine layer so WFA results stay comparable to old-engine runs
        // and the strategy itself stays untouched (Phase A constraint).
        const closed5m = agg5m.getClosed();
        if (closed5m.length < REGIME_WARMUP_BARS) {
          engineRejections.warmup++;
          continue;
        }
        const regimeView = regimeDetector.detect(closed5m, currentVix, 1.0);
        if (!TRENDING_REGIMES.has(regimeView.regime)) {
          engineRejections.regimeChop++;
          continue;
        }
        const regimeDirection = regimeView.regime === 'TRENDING_UP' ? 'BUY_CALL'
          : regimeView.regime === 'TRENDING_DOWN' ? 'BUY_PUT'
            : null;

        // Use incremental view instead of slicing
        const view = {
          m1: m1Buffer,
          m5: agg5m.getHistory(),
          m15: agg15m.getHistory()
        };

        // Note: Strategy evaluates the setup. We pass the pre-computed states to save time.
        const rec = p.confluenceMode 
          ? await strategy.evaluateConfluence({
              view,
              vix: currentVix,
              fii: mockMarketData.data.fiiBias,
              futBar: futBar
            })
          : await strategy.evaluateIncremental({
              view,
              vwap: vwapState,
              smc: smcState,
              vix: currentVix,
              fii: mockMarketData.data.fiiBias,
              avwap: avwap.snapshot(),
            });

        if (rec) {
          // Direction-vs-regime conflict gate (BREAKOUT is direction-agnostic).
          if (regimeDirection && rec.direction !== regimeDirection) {
            engineRejections.regimeConflict++;
          } else if (rec.orderType === 'LIMIT') {
            pendingOrder = { ...rec, _signalIdx: i, entryDate: barDate };
          } else {
            openTrade = { ...rec, _entryIdx: i, entryDate: barDate };
            dailyTrades++;
          }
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

  _manageOpenTrade(t, bar, idx, trades, setOpen, qAgent, useQLearning) {
    const dteNow = Math.max(0, (new Date(t.expiry) - bar.date) / 864e5);
    const liveIv = (bar.vix || 15) / 100;
    
    // Expiry check
    if (bar.date.toISOString().split('T')[0] >= t.expiry.split('T')[0]) {
      const exitPrem = t.optionType === 'CE' ? Math.max(bar.close - t.strike, 0.05) : Math.max(t.strike - bar.close, 0.05);
      const closed = this._closeTrade(t, exitPrem, bar.date, 'expiry', idx - t._entryIdx);
      trades.push(closed);
      if (useQLearning) qAgent.learn((closed.pnl / t.totalCost) * 100, closed.exitReason);
      setOpen(null);
      return;
    }

    // SL/Target Check
    const spot = bar.close;
    const currentPrice = this._bsmPrice(t.optionType, spot, t.strike, dteNow / 365, RISK_FREE, liveIv);
    
    if (currentPrice > (t.highWaterMark || 0)) t.highWaterMark = currentPrice;
    applyBreakevenShield(t, currentPrice);
    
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
      if (useQLearning) qAgent.learn((closed.pnl / t.totalCost) * 100, closed.exitReason);
      setOpen(null);
    }
  }

  _mockSelectStrike(type, criteria, market) {
    const spot = market.data.niftySpot;
    const atm = Math.round(spot / 50) * 50;
    const { mode = 'OTM', otmOffset = 1 } = criteria;
    let strike = mode === 'ATM' ? atm : (mode === 'OTM' ? (type === 'CE' ? atm + otmOffset * 50 : atm - otmOffset * 50) : (type === 'CE' ? atm - otmOffset * 50 : atm + otmOffset * 50));
    
    const T = Math.max(0.02, (new Date(market.data.currentExpiry) - new Date(market.data.timestamp)) / 864e5) / 365;
    const iv = market.data.indiaVIX / 100;
    const p = bsmPrice(type, spot, strike, T, RISK_FREE, iv);
    
    return {
      symbol: `NIFTY_V5_${type}_${strike}`,
      strike,
      price: Math.max(p || 0, 0.05),
      delta: bsmDelta(type, spot, strike, T, RISK_FREE, iv) || 0.5,
      expiry: market.data.currentExpiry
    };
  }

  _bsmPrice(t, s, k, T, r, v) {
    const p = bsmPrice(t, s, k, T, r, v);
    return Number.isFinite(p) ? Math.max(p, 0.05) : 0.05;
  }

  async _fetchCandles(interval, from, to) {
    const p = path.resolve(`data_bank/historical/nifty_spot_minute_wfa.json`);
    const data = JSON.parse(readFileSync(p, 'utf8')).candles;
    return data
      .filter(c => {
        const d = c.date.split('T')[0];
        return (!from || d >= from) && (!to || d <= to);
      })
      .map(c => ({ ...c, date: new Date(c.date) }));
  }

  _loadVix(interval) {
    const p = path.resolve(`data_bank/historical/india_vix_minute_wfa.json`);
    const map = new Map();
    if (existsSync(p)) {
      const data = JSON.parse(readFileSync(p, 'utf8')).candles;
      data.forEach(c => map.set(c.date, c.close));
    }
    return map;
  }

  _loadFutures() {
    const p = this._futuresPath || path.resolve(`data_bank/historical/nifty_fut_continuous_minute_wfa.json`);
    const map = new Map();
    if (!existsSync(p)) return map;
    const data = JSON.parse(readFileSync(p, 'utf8')).candles;
    for (const c of data) {
      // Spot file timestamps are stored as `YYYY-MM-DDTHH:MM:SS.000Z` strings;
      // futures file uses `YYYY-MM-DDTHH:MM:SS+0530`. Normalize both to the
      // same Date.toISOString() form so spot-bar lookups hit on key equality.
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
    return map;
  }

  _loadFii() {
    const p = path.resolve(`data_bank/historical/fii_historical.json`);
    return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : {};
  }

  _closeTrade(open, exitPrice, exitDate, exitReason, duration) {
    const slippage = 0.995;
    const effectiveExit = exitPrice * slippage;
    const pnl = (effectiveExit - open.entryPrice) * open.quantity - 60;
    return { ...open, exitPrice: effectiveExit, exitDate, exitReason, pnl, duration };
  }

  _computeMetrics(trades, capital) {
    if (!trades.length) return { totalTrades: 0, totalPnl: 0 };
    const wins = trades.filter(t => t.pnl > 0);
    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    return {
      totalTrades: trades.length,
      winRate: (wins.length / trades.length) * 100,
      totalPnl,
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
}
