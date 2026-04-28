/**
 * Backtest Engine — walk-forward simulation of the directional strategy
 */

import { bsmPrice, bsmDelta } from '../utils/math.js';
import { getNextWeeklyExpiry, DAY_MAP } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield } from '../execution/exit-rules.js';
import { createLogger } from '../utils/logger.js';
import defaultConfig from '../../config/default.json' with { type: 'json' };
import { readFileSync, existsSync } from 'fs';
import path from 'path';

const log = createLogger('Backtest');
const LOT_SIZE = Number(process.env.NIFTY_LOT_SIZE || defaultConfig.instrument.lotSize);
const RISK_FREE = 0.065;
const WARMUP = 60;

export class BacktestEngine {
  constructor(kite, StrategyClass) {
    this.kite = kite;
    this.StrategyClass = StrategyClass;
  }

  async run(p) {
    const { fromDate = '2025-10-01', toDate = new Date().toISOString().split('T')[0], interval = 'minute', capital = 100000, weeklyExpiry = 'Tuesday' } = p;
    const targetDayNum = DAY_MAP[weeklyExpiry] || 4;

    log.info(`🚀 Starting Backtest: ${fromDate} to ${toDate} (Cap: ₹${capital})`);
    const candles = await this._fetchCandles(interval, fromDate, toDate);
    if (!candles.length) throw new Error("No candles found");

    let vixMap = new Map();
    const loadVix = (pPath, isDaily = false) => {
      if (!existsSync(pPath)) return false;
      const pkg = JSON.parse(readFileSync(pPath, 'utf8'));
      if (!pkg.candles || pkg.candles.length === 0) return false;
      pkg.candles.forEach(c => vixMap.set(isDaily ? this._dateStr(c.date) : new Date(c.date).toISOString(), c.close));
      return true;
    };
    if (!loadVix(path.resolve(`data_bank/historical/vix_${interval}.json`))) {
      loadVix(path.resolve(`data_bank/historical/vix_day.json`), true);
    }

    const fiiHistory = existsSync(path.resolve(`data_bank/historical/fii_historical.json`))
      ? JSON.parse(readFileSync(path.resolve(`data_bank/historical/fii_historical.json`), 'utf8'))
      : {};

    log.info(`✅ Data Banks Synced: VIX(${vixMap.size}), FII(${Object.keys(fiiHistory).length})`);

    const startIdx = candles.findIndex(c => this._dateStr(c.date) >= fromDate);
    const trades = [];
    let openTrade = null, pendingOrder = null, lastDate = null, dailyTrades = 0, dailyDirection = null;

    const volumeProfileModule = await import('./volume-profile.js');
    const volumeProfile = new volumeProfileModule.default(0.5);

    const mockMarketData = { data: { niftySpot: 0, indiaVIX: 15, historicalCandles: [], volumeProfile } };
    const mockOptionsChain = {
      currentExpiry: null, currentLotSize: LOT_SIZE, getPCR: () => 1.0,
      selectStrike: (type, criteria) => {
        const spot = mockMarketData.data.niftySpot, atm = Math.round(spot / 50) * 50;
        const { mode = 'OTM', otmOffset = 1 } = criteria;
        let strike = mode === 'ATM' ? atm : (mode === 'OTM' ? (type === 'CE' ? atm + otmOffset * 50 : atm - otmOffset * 50) : (type === 'CE' ? atm - otmOffset * 50 : atm + otmOffset * 50));
        const T = Math.max(0.02, (new Date(mockOptionsChain.currentExpiry) - new Date(mockMarketData.data.timestamp)) / 864e5) / 365;
        const iv = mockMarketData.data.indiaVIX / 100;
        const p = bsmPrice(type, spot, strike, T, RISK_FREE, iv);
        const intrinsic = type === 'CE' ? Math.max(spot - strike, 0) : Math.max(strike - spot, 0);
        const finalPrice = Number.isFinite(p) ? Math.max(p, 0.05) : Math.max(intrinsic, 0.05);
        return { symbol: `NIFTY_BACKTEST_${type}_${strike}`, strike, price: finalPrice, delta: bsmDelta(type, spot, strike, T, RISK_FREE, iv) || 0.5, iv: (iv * 100).toFixed(1), expiry: mockOptionsChain.currentExpiry };
      }
    };

    const strategy = new this.StrategyClass(mockOptionsChain, mockMarketData);
    strategy.capital = capital; strategy.setCapital(capital); strategy.backtestMode = true;

    for (let i = 0; i < candles.length; i++) {
      const bar = candles[i], barDate = this._dateStr(bar.date), barDt = new Date(bar.date), barDateFull = barDt.toISOString();
      const currentVix = vixMap.get(barDateFull) || vixMap.get(barDate) || 15;

      mockMarketData.data.timestamp = barDateFull;
      mockMarketData.data.niftySpot = bar.close;
      mockMarketData.data.indiaVIX = currentVix;
      mockMarketData.data.fiiBias = fiiHistory[barDate] || { sentiment: 'Neutral', ratio: 0.5 };
      mockOptionsChain.currentExpiry = getNextWeeklyExpiry(barDt, targetDayNum).toISOString();
      volumeProfile.update(bar.close, bar.volume);

      if (i < startIdx) continue;

      if (pendingOrder) {
        const t = pendingOrder;
        if (t.optionType === 'CE' ? bar.low <= t.limitPriceSpot : bar.high >= t.limitPriceSpot) {
          openTrade = { ...t, _entryIdx: i, entryDate: barDate }; pendingOrder = null; dailyTrades++;
        } else if (i - t._signalIdx > 15) pendingOrder = null;
        continue;
      }

      if (openTrade) {
        const t = openTrade, dteNow = Math.max(0, (new Date(t.expiry) - barDt) / 864e5), liveIv = currentVix / 100;
        if (barDate >= this._dateStr(t.expiry)) {
          let exitPrem = 0.05;
          if (t.strategy === 'VERTICAL_SPREAD') {
            const longIntr = t.longLeg.optionType === 'CE' ? Math.max(bar.close - t.longLeg.strike, 0) : Math.max(t.longLeg.strike - bar.close, 0);
            const shortIntr = t.shortLeg.optionType === 'CE' ? Math.max(bar.close - t.shortLeg.strike, 0) : Math.max(t.shortLeg.strike - bar.close, 0);
            exitPrem = Math.max(longIntr - shortIntr, 0.05);
          } else {
            exitPrem = t.optionType === 'CE' ? Math.max(bar.close - t.strike, 0) : Math.max(t.strike - bar.close, 0);
          }
          trades.push(this._closeTrade(t, Math.max(exitPrem, 0.05), barDate, 'expiry', i - t._entryIdx));
          openTrade = null; continue;
        }

        const safePrice = (s) => {
          if (t.strategy === 'VERTICAL_SPREAD') {
            const p1 = bsmPrice(t.longLeg.optionType, s, t.longLeg.strike, dteNow / 365, RISK_FREE, liveIv);
            const p2 = bsmPrice(t.shortLeg.optionType, s, t.shortLeg.strike, dteNow / 365, RISK_FREE, liveIv);
            return (Number.isFinite(p1) && Number.isFinite(p2)) ? Math.max(p1 - p2, 0.05) : 0.05;
          }
          const p = bsmPrice(t.optionType, s, t.strike, dteNow / 365, RISK_FREE, liveIv);
          const intr = t.optionType === 'CE' ? Math.max(s - t.strike, 0) : Math.max(t.strike - s, 0);
          return Number.isFinite(p) ? Math.max(p, 0.05) : Math.max(intr, 0.05);
        };

        const checkExit = (s) => {
          const p = safePrice(s); if (!t.highWaterMark || p > t.highWaterMark) t.highWaterMark = p;
          if (t.strategy !== 'VERTICAL_SPREAD') applyBreakevenShield(t, p);
          return evaluateExit(t, { worst: p, best: p, spotWorst: s, spotBest: s, ageMinutes: i - t._entryIdx, currentTime: barDt });
        };

        const exit = (t.optionType === 'CE' || t.longLeg?.optionType === 'CE')
          ? (bar.close >= bar.open ? (checkExit(bar.low) || checkExit(bar.high)) : (checkExit(bar.high) || checkExit(bar.low)))
          : (bar.close < bar.open ? (checkExit(bar.high) || checkExit(bar.low)) : (checkExit(bar.low) || checkExit(bar.high)));

        if (exit) {
          let f = exit.exitPrice;
          if (exit.reason === 'structural-stop-loss' && t.stopLossIndex != null) f = safePrice(t.stopLossIndex);
          trades.push(this._closeTrade(t, f, barDate, exit.reason, i - t._entryIdx)); openTrade = null;
        }
        continue;
      }

      if (lastDate !== barDate) { 
        dailyTrades = 0; dailyDirection = null; lastDate = barDate; 
        mockOptionsChain.currentExpiry = getNextWeeklyExpiry(barDt);
      }
      if (dailyTrades >= 1) continue;
      const tMin = barDt.getHours() * 60 + barDt.getMinutes();
      if (interval !== 'day' && (tMin < 9 * 60 + 30 || tMin >= 15 * 60 + 15)) continue;

      const window = candles.slice(Math.max(0, i - 500), i + 1);
      mockMarketData.data.historicalCandles = window;
      const rec = await strategy.evaluate(window, { fiiBias: mockMarketData.data.fiiBias });
      if (rec && (!dailyDirection || rec.optionType === dailyDirection)) {
        if (rec.orderType === 'LIMIT') pendingOrder = { ...rec, _signalIdx: i, entryDate: barDate };
        else { openTrade = { ...rec, _entryIdx: i, entryDate: barDate }; dailyDirection = rec.optionType; dailyTrades++; }
      }
    }

    if (openTrade) trades.push(this._closeTrade(openTrade, openTrade.entryPrice * 0.85, this._dateStr(candles[candles.length - 1].date), 'END_OF_DATA', candles.length - 1 - openTrade._entryIdx));

    const metrics = this._computeMetrics(trades, capital);
    log.info(`🏁 Backtest Finished: ${trades.length} trades | PnL: ₹${metrics.totalPnl}`);
    return { trades, metrics, equityCurve: this._buildEquityCurve(trades, capital), candleCount: candles.length - startIdx, params: p };
  }

  _closeTrade(open, exitPrice, exitDate, exitReason, durationBars) {
    const slippage = open.strategy === 'VERTICAL_SPREAD' ? 0.99 : 0.995; // Higher slippage for multi-leg
    const effectiveExit = exitPrice * slippage;
    const brokerage = open.strategy === 'VERTICAL_SPREAD' ? 120 : 60; // ₹60 per leg
    const finalPnl = +((effectiveExit - open.entryPrice) * open.quantity - brokerage * open.lots).toFixed(0);
    return { ...open, exitPrice: effectiveExit, exitDate, exitReason, pnl: finalPnl, pnlPct: +(((effectiveExit - open.entryPrice) / open.entryPrice) * 100).toFixed(1), durationBars };
  }
  _dateStr(d) { return new Date(d).toISOString().split('T')[0]; }
  _computeMetrics(trades, capital) {
    if (!trades.length) return { totalTrades: 0, winRate: 0, totalPnl: 0, returnPct: 0, maxDrawdownPct: 0, profitFactor: 0, byReason: {}, message: 'No trades generated' };
    const wins = trades.filter(t => t.pnl > 0);
    const losses = trades.filter(t => t.pnl <= 0);
    const totalPnl = trades.reduce((s, t) => s + t.pnl, 0);
    const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
    const grossLoss = Math.abs(losses.reduce((s, t) => s + t.pnl, 0));
    const profitFactor = grossLoss > 0 ? +(grossWin / grossLoss).toFixed(2) : grossWin > 0 ? 999 : 0;
    let peak = capital, maxDD = 0, cum = 0;
    for (const t of trades) { cum += t.pnl; const eq = capital + cum; if (eq > peak) peak = eq; const dd = (peak - eq) / peak * 100; if (dd > maxDD) maxDD = dd; }
    return { totalTrades: trades.length, winRate: +((wins.length / trades.length) * 100).toFixed(1), totalPnl, returnPct: +((totalPnl / capital) * 100).toFixed(1), maxDrawdownPct: +maxDD.toFixed(1), profitFactor, byReason: trades.reduce((acc, t) => { acc[t.exitReason] = (acc[t.exitReason] || 0) + 1; return acc; }, {}) };
  }
  _buildEquityCurve(trades, capital) { let cum = 0; return trades.map(t => ({ date: t.exitDate, equity: +(capital + (cum += t.pnl)).toFixed(0) })); }
  async _fetchCandles(interval, from, to) {
    const dataBankPath = path.resolve(`data_bank/historical/nifty_${interval}.json`);
    if (existsSync(dataBankPath)) return JSON.parse(readFileSync(dataBankPath, 'utf8')).candles.map(c => ({ ...c, date: new Date(c.date) }));
    return [];
  }
}
export default BacktestEngine;
