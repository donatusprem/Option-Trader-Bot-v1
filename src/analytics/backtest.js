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

import { bsmPrice, historicalVolatility } from '../utils/math.js';
import { getNextWeeklyExpiry, DAY_MAP }      from '../utils/date-utils.js';
import SignalGenerator                     from './signals.js';
import TechnicalIndicators                 from './indicators.js';
import { createLogger }                    from '../utils/logger.js';
import defaultConfig                    from '../../config/default.json' with { type: 'json' };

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
      positionPct          = 15,      // % of capital per trade
      maxLots              = 1,
      assumedIV            = 0,       // 0 = auto from rolling hist-vol
      avoidFirstHour       = true,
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

    for (let i = startIdx; i < candles.length; i++) {
      const bar     = candles[i];
      const barDate = this._dateStr(bar.date);

      // ── 1. Check open position exit on this bar ─────────────────────────
      if (openTrade) {
        const t      = openTrade;
        const barDt  = new Date(bar.date);
        const hour   = barDt.getHours();
        const min    = barDt.getMinutes();
        const timeVal = hour * 100 + min;

        const expiry = new Date(t.expiry);
        const dteNow = Math.max(0, (expiry - barDt) / 864e5);
        const T      = dteNow / 365;
        const type   = t.optionType;
        const strike = t.strike;
        const iv     = t.iv;

        // Sniper Rule 1: STRICT v2.1 Hard Cutoff (2:45 PM)
        if (timeVal >= 1445) {
          const intrinsic = type === 'CE'
            ? Math.max(bar.close - strike, 0)
            : Math.max(strike - bar.close, 0);
          const exitPrice = Math.max(intrinsic, 0.05);
          trades.push(this._closeTrade(t, exitPrice, barDate, 'HARD_CUTOFF_1445', i - t._entryIdx));
          openTrade = null;
          continue;
        }

        // Force exit on or after expiry
        if (dteNow <= 0) {
          const intrinsic = type === 'CE'
            ? Math.max(bar.close - strike, 0)
            : Math.max(strike - bar.close, 0);
          const exitPrice = Math.max(intrinsic, 0.05);
          trades.push(this._closeTrade(t, exitPrice, barDate, 'EXPIRY', i - t._entryIdx));
          openTrade = null;
          continue;
        }

        // Intrabar worst/best option prices (using bar H/L for the underlying move)
        const spotBest  = type === 'CE' ? bar.high  : bar.low;  // best move for us
        const spotWorst = type === 'CE' ? bar.low   : bar.high; // worst move against us

        const optBest  = bsmPrice(type, spotBest,  strike, T, RISK_FREE, iv);
        const optWorst = bsmPrice(type, spotWorst, strike, T, RISK_FREE, iv);

        const slPrice  = +(t.entryPrice * (1 - stopLossPct    / 100)).toFixed(2);
        const tpPrice  = +(t.entryPrice * (1 + targetProfitPct / 100)).toFixed(2);
        
        const ageMinutes = (i - t._entryIdx) * 5; // assumes 5m interval
        const unrealizedPnlPctNow = ((optWorst - t.entryPrice) / t.entryPrice) * 100;

        // v2.1 Time-based exits
        // A. Loss early exit (60 min)
        if (ageMinutes >= 60 && unrealizedPnlPctNow < 0) {
          trades.push(this._closeTrade(t, optWorst, barDate, 'TIME_LOSS_60MIN', i - t._entryIdx));
          openTrade = null;
          continue;
        }
        // B. Stale trade exit (90 min)
        if (ageMinutes >= 90 && unrealizedPnlPctNow < 5) {
          trades.push(this._closeTrade(t, optWorst, barDate, 'TIME_STALE_90MIN', i - t._entryIdx));
          openTrade = null;
          continue;
        }

        // v2.1 Institutional Rule: Hard SL on Spot Level (Pivot Break)
        // Uses lowest low of previous 3 candles at time of entry (passed in t.slPriceSpot)
        if (t.slPriceSpot) {
          const pivotBroken = type === 'CE' ? bar.low <= t.slPriceSpot : bar.high >= t.slPriceSpot;
          if (pivotBroken) {
            const intrinsic = type === 'CE' ? Math.max(bar.close - strike, 0) : Math.max(strike - bar.close, 0);
            const exitPrice = Math.max(intrinsic, 0.05);
            trades.push(this._closeTrade(t, exitPrice, barDate, 'SPOT_PIVOT_BREAK', i - t._entryIdx));
            openTrade = null;
            continue;
          }
        }

        // Dynamic Trailing SL logic
        t.peakPrice = Math.max(t.peakPrice || 0, optBest);
        const peakPnlPct = ((t.peakPrice - t.entryPrice) / t.entryPrice) * 100;
        
        // v2.1 Trailing: if we hit 5% gain, trail strictly at 10% from peak
        if (peakPnlPct >= 5) {
          const trailingSL = +(t.peakPrice * 0.90).toFixed(2);
          if (optWorst <= trailingSL) {
             trades.push(this._closeTrade(t, trailingSL, barDate, 'TRAILING_STOP', i - t._entryIdx));
             openTrade = null;
             continue;
          }
        }

        if (optWorst <= slPrice) {
          trades.push(this._closeTrade(t, slPrice, barDate, 'STOP_LOSS', i - t._entryIdx));
          openTrade = null;
          continue;
        }
        if (optBest >= tpPrice) {
          trades.push(this._closeTrade(t, tpPrice, barDate, 'TAKE_PROFIT', i - t._entryIdx));
          openTrade = null;
          continue;
        }
        continue; // position still alive
      }

      // ── 2. No open trade — check for entry signal ───────────────────────
      // Time filter (only applies to intraday intervals)
      if (interval !== 'day') {
        const barDt  = new Date(bar.date);
        const tMin   = barDt.getHours() * 60 + barDt.getMinutes();
        if (avoidFirstHour && tMin >= 9*60+15 && tMin < 10*60+15) continue;
        if (avoidLastHour  && tMin >= 14*60+30)                    continue;
      }

      // Rolling window for indicators (last 1000 bars for 75m trend context)
      const window = candles.slice(Math.max(0, i - 1000), i + 1);
      if (window.length < 50) continue;

      // IV: rolling 20-bar historical vol, or user-supplied
      const closes = window.map(c => c.close);
      const iv = assumedIV > 0
        ? assumedIV / 100
        : Math.max(0.15, Math.min(0.65, historicalVolatility(closes.slice(-20), 252)));

      // Institutional Context
      const candles75 = TechnicalIndicators.resample(window, 15);

      // Signal
      const context = {
        backtestMode: true,
        params:       indicatorParams,
        threshold:    signalThreshold,
        pcr:          null,    // no historical PCR data
        fiiBias:      null,    // no historical FII data
        candles75,
        maxVwapDist
      };
      const sig = SignalGenerator.generate(window, null, context);

      if (sig.direction === 'NEUTRAL')                          continue;
      if (sig.confirmations < requiredConfirmations)            continue;
      if (sig.timeFilter)                                       continue;

      // Volume filter (handled inside signals.js now)
      // const volOk = sig.indicators.volumeRatio
      //   ? parseFloat(sig.indicators.volumeRatio) >= minVolumeMultiple
      //   : true;
      // if (!volOk) continue;

      // DTE Check
      const expiry    = getNextWeeklyExpiry(new Date(barDate), targetDayNum);
      const expiryStr = expiry.toISOString().split('T')[0];
      const dte       = Math.max(0.5, (expiry - new Date(barDate)) / 864e5);
      const T         = dte / 365;

      const spot      = bar.close;
      const atm       = Math.round(spot / 50) * 50;
      const type      = sig.direction === 'BUY_CALL' ? 'CE' : 'PE';
      
      // v2.1 Adaptive Strike Hunt (Backtest Version)
      const currentEquity = capital + trades.reduce((sum, t) => sum + t.pnl, 0);
      const maxCapitalForTrade = currentEquity * (positionPct / 100);
      
      let strike = null;
      let entryPrice = 0;
      let selectedOtmOffset = p.otmOffset !== undefined ? p.otmOffset : 1;
      const strikeMode = p.strikeMode || 'OTM';

      // Hunt loop
      for (let offset = selectedOtmOffset; offset <= 10; offset++) {
        let candidateStrike;
        if (strikeMode === 'ATM') {
          candidateStrike = atm;
        } else if (strikeMode === 'OTM') {
          candidateStrike = type === 'CE' ? atm + offset * 50 : atm - offset * 50;
        } else { // ITM
          candidateStrike = type === 'CE' ? atm - offset * 50 : atm + offset * 50;
        }

        const candidatePrice = bsmPrice(type, spot, candidateStrike, T, RISK_FREE, iv);
        const candidateCost = candidatePrice * LOT_SIZE;

        if (candidateCost <= maxCapitalForTrade && candidatePrice >= 0.50) {
          strike = candidateStrike;
          entryPrice = candidatePrice;
          selectedOtmOffset = offset;
          break;
        }
        
        // If we were already OTM and still too expensive, keep stepping OTM.
        // If we were ITM/ATM, switch to OTM hunt.
        if (offset === selectedOtmOffset && candidateCost > maxCapitalForTrade) {
          log.debug(`Strike ${candidateStrike} too expensive (₹${candidateCost.toFixed(0)} > ₹${maxCapitalForTrade.toFixed(0)}). Hunting OTM...`);
        }
      }

      if (!strike || entryPrice < 0.50) continue; 

      const costPerLot = entryPrice * LOT_SIZE;
      if (costPerLot > currentEquity) continue;

      // v2.1 Spot Pivot SL (Lowest/Highest of last 3 candles)
      const last3 = window.slice(-3);
      const pivotSL = type === 'CE' 
        ? Math.min(...last3.map(c => c.low)) - 2  // 2 pt buffer
        : Math.max(...last3.map(c => c.high)) + 2; // 2 pt buffer

      const maxCapital = currentEquity * (positionPct / 100);
      const lots       = Math.min(maxLots, Math.floor(Math.max(maxCapital, costPerLot) / costPerLot));
      if (lots < 1) continue;

      openTrade = {
        entryDate:  barDate,
        entryPrice: +entryPrice.toFixed(2),
        entrySpot:  spot,
        strike,
        optionType: type,
        expiry:     expiryStr,
        dte:        +dte.toFixed(1),
        lots,
        quantity:   lots * LOT_SIZE,
        signal:     sig.direction,
        score:      sig.score,
        confirmations: sig.confirmations,
        slPriceSpot: pivotSL,
        iv:         +iv.toFixed(4),
        _entryIdx:  i, // internal: for duration calc
      };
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
    };
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  _closeTrade(open, exitPrice, exitDate, exitReason, durationBars) {
    const COMMISSION_PER_LOT = 60; // Flat brokerage + taxes per trade
    const SLIPPAGE_PCT       = 0.5; // Estimated execution slippage on market orders

    // Apply slippage to exitPrice (pessimistic)
    const effectiveExit = exitPrice * (1 - SLIPPAGE_PCT / 100);
    
    // Revenue - Cost - Commission
    const grossPnl = (effectiveExit - open.entryPrice) * open.quantity;
    const finalPnl = +(grossPnl - (COMMISSION_PER_LOT * open.lots)).toFixed(0);
    
    const pnlPct = +(((effectiveExit - open.entryPrice) / open.entryPrice) * 100).toFixed(1);
    return { ...open, exitPrice: effectiveExit, exitDate, exitReason, pnl: finalPnl, pnlPct, durationBars };
  }

  _dateStr(dateVal) {
    return new Date(dateVal).toISOString().split('T')[0];
  }

  async _fetchCandles(interval, from, to) {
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
