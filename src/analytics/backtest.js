/**
 * Backtest Engine — walk-forward simulation of the directional strategy
 * on historical OHLCV candles.
 *
 * Option pricing:  Black-Scholes-Merton with rolling historical vol as IV proxy.
 * Signal engine:   Same SignalGenerator used live (backtestMode bypasses real-time
 *                  time filters so the engine can apply per-bar checks instead).
 * Exit logic:      Intrabar high/low used to check if SL or TP was touched during
 *                  the bar before the close, giving realistic fill simulation.
 */

import { bsmPrice, bsmDelta, historicalVolatility } from '../utils/math.js';
import { getNextWeeklyExpiry, DAY_MAP }      from '../utils/date-utils.js';
import DirectionalStrategy               from '../strategies/directional.js';
import { evaluateExit, applyBreakevenShield } from '../execution/exit-rules.js';
import { createLogger }                    from '../utils/logger.js';
import defaultConfig                    from '../../config/default.json' with { type: 'json' };
import { readFileSync, existsSync }         from 'fs';
import path from 'path';

const log        = createLogger('Backtest');
const LOT_SIZE   = Number(process.env.NIFTY_LOT_SIZE || defaultConfig.instrument.lotSize);
const RISK_FREE  = 0.065;
const WARMUP     = 60; // candles needed before first signal evaluation

export class BacktestEngine {
  constructor(kite) {
    this.kite = kite;
  }

  /**
   * Run a full backtest.
   * @param {object} p - parameter bundle from the UI
   * @returns {object} { trades, metrics, equityCurve, candleCount, params }
   */
  async run(p) {
    const {
      fromDate             = '2025-10-01',
      toDate               = new Date().toISOString().split('T')[0],
      interval             = 'day',
      signalThreshold      = 7,
      requiredConfirmations = 3,
      minVolumeMultiple    = 1.2,
      stopLossPct          = 20,
      targetProfitPct      = 40,
      otmOffset            = 1,
      strikeMode           = 'OTM',   // 'ATM' | 'OTM' | 'ITM'
      capital              = 12000,
      slippagePct          = 0.5,     // v3.1: Account for OTM spreads
      positionPct          = 15,      // % of capital per trade
      maxLots              = 1,
      assumedIV            = 0,       // 0 = auto from rolling hist-vol
      avoidLastHour        = true,
      maxVwapDist          = 0.4,
      adxThreshold         = 22,
      // Indicator param overrides
      supertrendPeriod     = 10,
      supertrendMultiplier = 3,
      rsiPeriod            = 14,
      emaFast              = 9,
      emaMedium            = 21,
      emaSlow              = 50,
      macdFast             = 12,
      macdSlow             = 26,
      macdSignal           = 9,
      weeklyExpiry         = 'Tuesday'
    } = p;

    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;
    this.capital = capital;

    // ── Build custom indicator params so the UI overrides take effect ──────
    const indicatorParams = {
      rsi:        { period: rsiPeriod, overbought: 70, oversold: 30 },
      macd:       { fast: macdFast, slow: macdSlow, signal: macdSignal },
      bollinger:  { period: 20, stdDev: 2 },
      ema:        { fast: emaFast, medium: emaMedium, slow: emaSlow },
      atr:        { period: 14 },
      vwap:       { enabled: true },
      supertrend: { period: supertrendPeriod, multiplier: supertrendMultiplier },
      adx:        { period: 14, threshold: adxThreshold },
    };

    // ── Fetch candles with warmup buffer ───────────────────────────────────
    // WARMUP=60 trading days ≈ 90 calendar days (weekends + holidays)
    const warmupDays  = interval === 'day' ? Math.ceil(WARMUP * 1.6) : 90;
    const fetchFrom   = new Date(fromDate);
    fetchFrom.setDate(fetchFrom.getDate() - warmupDays);
    const fromStr = fetchFrom.toISOString().split('T')[0] + ' 00:00:00';
    const toStr   = toDate + ' 23:59:59';

    log.info(`Fetching ${interval} candles from ${fromStr} to ${toStr}`);
    const candles = await this._fetchCandles(interval, fromStr, toStr);

    if (candles.length < WARMUP + 5) {
      throw new Error(`Not enough data: ${candles.length} candles. Need at least ${WARMUP + 5}.`);
    }

    // ── Find start index (first bar on or after fromDate) ──────────────────
    const startIdx = candles.findIndex(c => this._dateStr(c.date) >= fromDate);
    if (startIdx < 0) {
      throw new Error(`No candles found on or after ${fromDate}. Check your date range.`);
    }
    if (startIdx < WARMUP) {
      log.warn(`Only ${startIdx} warmup bars available (need ${WARMUP}). Using what we have.`);
    }

    log.info(`Warmup: ${startIdx} bars | Backtest bars: ${candles.length - startIdx}`);

    // ── Walk-forward simulation ────────────────────────────────────────────
    const trades    = [];
    let   openTrade = null;
    let   pendingOrder = null;
    
    // v3.1: Dynamic Volume Profile for Backtest
    const volumeProfile = new (await import('./volume-profile.js')).default(0.5);

    // Initialize Strategy with Mock Components
    const mockMarketData = { 
      data: { 
        niftySpot: 0, 
        indiaVIX: 0, 
        niftyFutures: null,
        historicalCandles: [],
        volumeProfile: volumeProfile // Inject for Strategy
      } 
    };

    const mockOptionsChain = {
      currentExpiry: null,
      currentLotSize: LOT_SIZE,
      chain: new Map(),
      getPCR: () => p.pcr || 1.0,
      getMaxPain: () => 0,
      getSupportResistance: () => ({ 
        resistance: { strike: 0, oi: 0 }, 
        support: { strike: 0, oi: 0 } 
      }),
      selectStrike: (type, criteria) => {
        // Implementation of strike selection using BSM
        const spot = mockMarketData.data.niftySpot;
        const atm = Math.round(spot / 50) * 50;
        const { mode = 'OTM', otmOffset = 1 } = criteria;
        
        let strike;
        if (mode === 'ATM') strike = atm;
        else if (mode === 'OTM') strike = type === 'CE' ? atm + otmOffset * 50 : atm - otmOffset * 50;
        else strike = type === 'CE' ? atm - otmOffset * 50 : atm + otmOffset * 50;
        
        const dteNow = Math.max(0.5, (new Date(mockOptionsChain.currentExpiry) - new Date(mockMarketData.data.timestamp)) / 864e5);
        const T = dteNow / 365;
        const iv = mockMarketData.data.indiaVIX / 100;

        const price = bsmPrice(type, spot, strike, T, RISK_FREE, iv);
        const delta = bsmDelta(type, spot, strike, T, RISK_FREE, iv);
        
        return {
          symbol: `NIFTY_BACKTEST_${type}_${strike}`,
          strike,
          price,
          delta,
          iv: (iv * 100).toFixed(1),
          theta: 0, gamma: 0, vega: 0
        };
      }
    };

    const strategy = new DirectionalStrategy(mockOptionsChain, mockMarketData);
    strategy.capital = capital;
    strategy.setCapital(capital);
    // Tells the strategy to skip FII / futures-OI signals (no reliable historical data).
    strategy.backtestMode = true;

    for (let i = startIdx; i < candles.length; i++) {
      const bar     = candles[i];
      const barDate = this._dateStr(bar.date);
      const barDt   = new Date(bar.date);
      const tMin    = barDt.getHours() * 60 + barDt.getMinutes();

      // ── 0. Handle Pending Limit Orders ────────────────────────────
      if (pendingOrder) {
        const t = pendingOrder;
        const hit = t.optionType === 'CE' 
          ? bar.low <= t.limitPriceSpot 
          : bar.high >= t.limitPriceSpot;
          
        if (hit) {
          log.debug(`[${barDate}] LIMIT ORDER FILLED: ${t.signal.direction} @ Spot ${t.limitPriceSpot.toFixed(1)} (Entry: ₹${t.entryPrice})`);
          openTrade = { ...t, _entryIdx: i, entryDate: barDate };
          pendingOrder = null;
          this._dailyTrades++;
        } else {
          const age = i - t._signalIdx;
          if (age > 15) { // Scalper Pivot: Cancel after 15 mins (1-min candles)
            log.debug(`[${barDate}] LIMIT ORDER CANCELLED (STALE): ${t.symbol}`);
            pendingOrder = null;
          }
          continue; // Don't look for new trades while one is pending
        }
      }

      // ── 1. Check open position exit on this bar ─────────────────────────
      if (openTrade) {
        const t      = openTrade;
        const expiry = new Date(t.expiry);
        const dteNow = Math.max(0, (expiry - barDt) / 864e5);
        const T      = dteNow / 365;
        const type   = t.optionType;
        const strike = t.strike;
        const iv     = parseFloat(t.iv) / 100; // Convert "15.2" back to 0.152

        // Force exit on or after expiry — compare date strings (IST) to avoid UTC midnight bug
        if (barDate > t.expiry) {
          const intrinsic = type === 'CE'
            ? Math.max(bar.close - strike, 0)
            : Math.max(strike - bar.close, 0);
          const exitPrice = Math.max(intrinsic, 0.05);
          trades.push(this._closeTrade(t, exitPrice, barDate, 'expiry', i - t._entryIdx));
          openTrade = null;
          continue;
        }

        // Intrabar worst/best option prices (using bar H/L for the underlying move)
        const spotBest  = type === 'CE' ? bar.high  : bar.low;
        const spotWorst = type === 'CE' ? bar.low   : bar.high;

        // BSM returns NaN as T → 0; on expiry day fall back to intrinsic with a small
        // time-value floor so the exit-rule snapshot is always a finite number.
        const intrinsic = (s) => type === 'CE' ? Math.max(s - strike, 0) : Math.max(strike - s, 0);
        const safe = (priceFn, spot) => {
          const px = priceFn(type, spot, strike, T, RISK_FREE, iv);
          if (Number.isFinite(px)) return px;
          return Math.max(intrinsic(spot), 0.05);
        };

        const optBest  = safe(bsmPrice, spotBest);
        const optWorst = safe(bsmPrice, spotWorst);

        // HWM tracked on best intrabar option price (drives trailing-stop activation)
        if (!t.highWaterMark || optBest > t.highWaterMark) {
          t.highWaterMark = optBest;
        }

        // Apply breakeven shield (mutates t.stopLoss in-place at +5%)
        applyBreakevenShield(t, optBest);

        // Shared exit rules — same code path the live engine runs.
        // Pass both spot and premium so the SL/TP triggers use spot levels
        // (where the thesis dies) and the fill price uses the realised premium.
        const ageMinutes = i - t._entryIdx;
        const exit = evaluateExit(t, {
          worst: optWorst,
          best:  optBest,
          spotWorst,
          spotBest,
          ageMinutes,
          currentTime: barDt,
          currentVix: null,
        });

        if (exit) {
          // Realism fix: re-price at the trigger spot for spot-level SL exits.
          // For premium-target, exit.exitPrice is already the premium level — no re-pricing.
          let fillPrice = exit.exitPrice;
          if (exit.reason === 'structural-stop-loss' && t.stopLossIndex != null) {
            fillPrice = safe(bsmPrice, t.stopLossIndex);
          }
          trades.push(this._closeTrade(t, fillPrice, barDate, exit.reason, i - t._entryIdx));
          openTrade = null;
          if (exit.reason === 'structural-stop-loss' || exit.reason === 'intraday-cutoff') {
            this._consecutiveLosses = (this._consecutiveLosses || 0) + 1;
          } else if (exit.reason === 'premium-target' || exit.reason === 'trailing-stop') {
            this._consecutiveLosses = 0;
          }
          continue;
        }

        continue;
      }

      // ── 2. No open trade ───────────────────────────────────────────────
      if (!this._lastDate || this._lastDate !== barDate) {
          this._dailyTrades = 0;
          this._dailyDirection = null;  // reset direction lock each day
          this._lastDate = barDate;
      }

      // Per-day cap: 1 quality setup per day. After the first institutional
      // zone fires, re-entries tend to chase mitigated zones in noisy price action.
      if (this._dailyTrades >= 1) continue;
      
      // Time filter (only applies to intraday intervals)
      if (interval !== 'day') {
        // Skip opening 15 minutes (9:15–9:29): let the initial range form.
        // Plenty of quality SMC setups appear from 9:30 onwards.
        if (tMin < 9*60+30) continue;
        // Never enter after 14:30 IST — must have time to reach the premium target.
        if (tMin >= 14 * 60 + 30) continue;
      }

      // Rolling window for indicators
      const window = candles.slice(Math.max(0, i - 1000), i + 1);
      if (window.length < 50) continue;

      const spot = bar.close;
      const closes = window.map(c => c.close);
      const ivValue = assumedIV > 0
        ? assumedIV / 100
        : historicalVolatility(closes.slice(-20), 252);
      
      const iv = Math.max(0.10, Math.min(0.80, isNaN(ivValue) ? 0.16 : ivValue));

      // Update Mock State for Strategy
      const expiry = getNextWeeklyExpiry(new Date(barDate), targetDayNum);
      const expiryStr = this._dateStr(expiry);
      
      mockMarketData.data.niftySpot = spot;
      mockMarketData.data.indiaVIX = p.vix || (iv * 100);
      mockMarketData.data.historicalCandles = window;
      mockMarketData.data.timestamp = bar.date;
      mockOptionsChain.currentExpiry = expiryStr;
      
      // v3.1: Update Volume Profile
      volumeProfile.update(bar.close, bar.volume);

      // RUN REAL STRATEGY PIPELINE (truthful backtest)
      const recommendation = await strategy.evaluate(window, { 
        pcr: p.pcr, 
        fiiBias: p.fiiBias ? { sentiment: p.fiiBias } : null
      });

      if (!recommendation) continue;

      // Daily direction lock: once a CE or PE trade is taken, only the same
      // direction is allowed for the rest of the session. Intraday SMA flips
      // frequently produce false counter-direction setups during choppy markets.
      if (this._dailyDirection && recommendation.optionType !== this._dailyDirection) {
        log.debug(`[${barDate}] Direction lock (${this._dailyDirection}): skipping ${recommendation.optionType}`);
        continue;
      }

      const tradeProposal = {
        ...recommendation,
        _signalIdx: i,
        entryDate: barDate
      };

      if (recommendation.orderType === 'LIMIT' && recommendation.limitPriceSpot) {
        log.debug(`[${barDate}] PLACING LIMIT ORDER: ${tradeProposal.signal.direction} @ Spot ${recommendation.limitPriceSpot.toFixed(1)}`);
        pendingOrder = tradeProposal;
      } else {
        openTrade = { ...tradeProposal, _entryIdx: i, entryDate: barDate };
        this._dailyDirection = recommendation.optionType;
        this._dailyTrades++;
      }
    }

    // Close any position still open at end of data
    if (openTrade) {
      const last  = candles[candles.length - 1];
      const lastDate = this._dateStr(last.date);
      const exitPrice = +(openTrade.entryPrice * 0.85).toFixed(2); // pessimistic close
      trades.push(this._closeTrade(openTrade, exitPrice, lastDate, 'END_OF_DATA',
        candles.length - 1 - openTrade._entryIdx));
    }

    const metrics     = this._computeMetrics(trades, capital);
    const equityCurve = this._buildEquityCurve(trades, capital);

    if (trades.length === 0) {
      log.info(`Backtest complete: 0 trades | ${metrics.message}`);
    } else {
      log.info(`Backtest complete: ${trades.length} trades | PnL: ₹${metrics.totalPnl} | WinRate: ${metrics.winRate}%`);
    }

    return {
      trades:       trades.map(t => { const { _entryIdx, ...rest } = t; return rest; }),
      metrics,
      equityCurve,
      candleCount:  candles.length - startIdx,
      params:       { ...p, indicatorParams },
      rejections:   strategy.setupDetector?.rejectionCounts || {},
    };
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  _closeTrade(open, exitPrice, exitDate, exitReason, durationBars) {
    const COMMISSION_PER_LOT = 60; // Flat brokerage + taxes per trade
    const SLIPPAGE_PCT       = this.params?.slippagePct || 0.5; // Estimated execution slippage on market orders

    // Apply slippage to exitPrice (pessimistic)
    const effectiveExit = exitPrice * (1 - SLIPPAGE_PCT / 100);
    
    // Revenue - Cost - Commission
    const grossPnl = (effectiveExit - open.entryPrice) * open.quantity;
    const finalPnl = +(grossPnl - (COMMISSION_PER_LOT * open.lots)).toFixed(0);
    
    const pnlPct = +(((effectiveExit - open.entryPrice) / open.entryPrice) * 100).toFixed(1);
    return { ...open, exitPrice: effectiveExit, exitDate, exitReason, pnl: finalPnl, pnlPct, durationBars };
  }

  _dateStr(dateVal) {
    const d = new Date(dateVal);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  /**
   * Estimate option price using BSM for realistic exit pricing.
   * Used by hard cutoff / time exits where intrinsic alone is misleading.
   */
  _estimateOptionPrice(type, spot, strike, T, iv) {
    const r = 0.065;
    let price = bsmPrice(type, spot, strike, T, r, iv);
    
    if (isNaN(price)) {
      // Fallback to intrinsic + tiny time value if not yet expired
      const intrinsic = type === 'CE' ? Math.max(0, spot - strike) : Math.max(0, strike - spot);
      price = T > 0 ? intrinsic + 0.5 : intrinsic; 
    }
    
    return Math.max(+(price.toFixed(2)), 0.05);
  }

  async _fetchCandles(interval, from, to) {
    // v3.2 Scalper: Try loading high-resolution 1-minute data from Yahoo Finance bridge first
    if (interval === 'minute') {
      const yfPath = path.resolve('data/historical/yfinance_nifty_1m.json');
      if (existsSync(yfPath)) {
        try {
          const raw = readFileSync(yfPath, 'utf8');
          const candles = JSON.parse(raw);
          log.info(`✅ Using Yahoo Finance 1-minute data (${candles.length} candles)`);
          return candles.map(c => ({
            ...c,
            date: new Date(c.date)
          }));
        } catch (e) {
          log.warn(`Failed to parse Yahoo data, falling back to Kite: ${e.message}`);
        }
      }
    }

    // For 75-minute, build from 15-minute candles (same as live chart endpoint)
    const fetchInterval = interval === '75minute' ? '15minute' : interval;
    
    // Kite API has limits on how much historical data can be fetched in one call
    // (e.g. 5minute is usually limited to ~100 days)
    // We'll chunk the request if needed
    const start = new Date(from);
    const end = new Date(to);
    const allCandles = [];
    
    let currentStart = new Date(start);
    while (currentStart < end) {
      let currentEnd = new Date(currentStart);
      currentEnd.setDate(currentEnd.getDate() + 60); // 60 day chunks
      if (currentEnd > end) currentEnd = end;
      
      const fromStr = currentStart.toISOString().split('T')[0] + ' 00:00:00';
      const toStr = currentEnd.toISOString().split('T')[0] + ' 23:59:59';
      
      log.debug(`Fetching chunk: ${fromStr} to ${toStr}`);
      const result = await this.kite.getHistoricalData(256265, fetchInterval, fromStr, toStr);
      
      if (result?.candles) {
        allCandles.push(...result.candles.map(c => ({
          date: c[0], open: c[1], high: c[2], low: c[3], close: c[4], volume: c[5]
        })));
      }
      
      currentStart.setDate(currentStart.getDate() + 61);
    }

    if (interval === '75minute') {
      return this._aggregate75min(allCandles);
    }
    return allCandles;
  }

  _aggregate75min(candles) {
    const bucketSec = 75 * 60;
    const groups = {};
    for (const c of candles) {
      const ts = Math.floor(new Date(c.date).getTime() / 1000);
      const bucket = Math.floor(ts / bucketSec) * bucketSec;
      if (!groups[bucket]) groups[bucket] = [];
      groups[bucket].push(c);
    }
    return Object.entries(groups)
      .sort((a, b) => a[0] - b[0])
      .map(([, g]) => ({
        date:   g[0].date,
        open:   g[0].open,
        high:   Math.max(...g.map(c => c.high)),
        low:    Math.min(...g.map(c => c.low)),
        close:  g[g.length - 1].close,
        volume: g.reduce((s, c) => s + c.volume, 0),
      }));
  }

  _computeMetrics(trades, capital) {
    if (trades.length === 0) {
      return { totalTrades: 0, message: 'No trades triggered. Try lowering the signal threshold or confirmations.' };
    }

    const wins   = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const totalPnl  = trades.reduce((s, t) => s + t.pnl, 0);
    const winRate   = wins.length / trades.length;
    const avgWin    = wins.length   ? wins.reduce((s, t)   => s + t.pnl, 0) / wins.length   : 0;
    const avgLoss   = losses.length ? losses.reduce((s, t) => s + t.pnl, 0) / losses.length : 0;
    const grossWins = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    const profitFactor = grossLoss > 0 ? grossWins / grossLoss : grossWins > 0 ? 999 : 0;

    // Max drawdown
    let peak = capital, maxDD = 0, equity = capital;
    for (const t of trades) {
      equity += t.pnl;
      if (equity > peak) peak = equity;
      const dd = peak > 0 ? (peak - equity) / peak * 100 : 0;
      if (dd > maxDD) maxDD = dd;
    }

    // Max consecutive losses
    let maxConsec = 0, consec = 0;
    for (const t of trades) {
      consec = t.pnl <= 0 ? consec + 1 : 0;
      if (consec > maxConsec) maxConsec = consec;
    }

    // Expectancy per trade (₹)
    const expectancy = (winRate * avgWin) + ((1 - winRate) * avgLoss);

    // Exit reason breakdown
    const byReason = trades.reduce((acc, t) => {
      acc[t.exitReason] = (acc[t.exitReason] || 0) + 1;
      return acc;
    }, {});

    return {
      totalTrades:     trades.length,
      wins:            wins.length,
      losses:          losses.length,
      winRate:         +(winRate * 100).toFixed(1),
      totalPnl:        +totalPnl.toFixed(0),
      returnPct:       +((totalPnl / capital) * 100).toFixed(1),
      finalCapital:    +(capital + totalPnl).toFixed(0),
      avgWin:          +avgWin.toFixed(0),
      avgLoss:         +avgLoss.toFixed(0),
      bestTrade:       +Math.max(...trades.map(t => t.pnl)).toFixed(0),
      worstTrade:      +Math.min(...trades.map(t => t.pnl)).toFixed(0),
      winLossRatio:    avgLoss !== 0 ? +(Math.abs(avgWin / avgLoss)).toFixed(2) : 0,
      profitFactor:    +profitFactor.toFixed(2),
      maxDrawdownPct:  +maxDD.toFixed(1),
      maxConsecLosses: maxConsec,
      expectancy:      +expectancy.toFixed(0),
      byReason,
    };
  }

  _buildEquityCurve(trades, capital) {
    let cum = 0;
    return trades.map(t => ({
      date:   t.exitDate,
      pnl:    t.pnl,
      cumPnl: +(cum += t.pnl).toFixed(0),
      equity: +(capital + cum).toFixed(0),
    }));
  }
}

export default BacktestEngine;
