/**
 * Trade Logger — persistent trade journal with full audit trail.
 * Stores all trades, signals, and P&L to local JSON files.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../utils/logger.js';
import { optionRoundTripCharges } from '../utils/charges.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('TradeLogger');
const TRADES_DIR = path.resolve(__dirname, '../../data/trades');

const istToday = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** Realised P&L of a trade: its final exit plus any partial exits before it. */
export const realisedPnl = t => (t.exit?.pnl || 0) + (t.partialExits || []).reduce((s, p) => s + p.pnl, 0);

export class TradeLogger {
  constructor({ dir = TRADES_DIR } = {}) {
    this.dir = dir;
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this._openDay(istToday());
  }

  _openDay(day) {
    this.day = day;
    this.todayFile = path.join(this.dir, `${day}.json`);
    const isNewDay = !existsSync(this.todayFile);
    this.trades = this._load();
    if (isNewDay) {
      // A live position left open overnight is still ours to manage.
      const previous = this._dayFiles().filter(f => f < `${day}.json`).at(-1);
      const carried = previous ? this._read(previous).filter(t => t.status === 'OPEN' && t.mode === 'live') : [];
      if (carried.length) {
        log.warn(`Carrying ${carried.length} live trade(s) still open from ${previous}`);
        this.trades = carried.map(t => ({ ...t, carriedFrom: previous }));
        this._save();
      }
    }
  }

  /** The bot can run for days: start a new journal when the IST date changes. */
  _rollDay() {
    const today = istToday();
    if (today !== this.day) this._openDay(today);
  }

  _dayFiles() {
    return readdirSync(this.dir).filter(f => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
  }

  _read(file) {
    try {
      return JSON.parse(readFileSync(path.join(this.dir, file), 'utf-8'));
    } catch (e) {
      log.warn(`Could not read trade file ${file}`, { error: e.message });
      return [];
    }
  }

  /** Closed trades from `fromDay` (YYYY-MM-DD) to now, oldest first. */
  getClosedSince(fromDay) {
    return this._dayFiles().filter(f => f >= `${fromDay}.json`).flatMap(f =>
      (f === path.basename(this.todayFile) ? this.trades : this._read(f)).filter(t => t.status === 'CLOSED' && t.exit));
  }

  _load() {
    try {
      if (existsSync(this.todayFile)) {
        return JSON.parse(readFileSync(this.todayFile, 'utf-8'));
      }
    } catch (e) {
      log.warn('Could not load today trades', { error: e.message });
    }
    return [];
  }

  _save() {
    writeFileSync(this.todayFile, JSON.stringify(this.trades, null, 2));
  }

  /** Log a trade entry */
  logEntry(trade) {
    this._rollDay();
    const entry = {
      id: `T${Date.now()}`,
      type: 'ENTRY',
      timestamp: trade.timestamp || new Date().toISOString(),
      symbol: trade.symbol,
      optionType: trade.optionType,
      strike: trade.strike,
      lots: trade.lots,
      quantity: trade.quantity,
      premium: trade.premium,
      totalCost: trade.totalCost,
      stopLoss: trade.stopLoss,
      target: trade.target,
      trailingStop: trade.trailingStop,
      trailingActivationPct: trade.trailingActivationPct,
      signal: trade.signal,
      spot: trade.spot,
      vix: trade.vix,
      iv: trade.iv,
      delta: trade.delta,
      kellyFraction: trade.kellyFraction,
      orderId: trade.orderId || null,
      // Everything the exit rules and the learner need. Dropping these is what left
      // stops, targets and trailing silently switched off.
      mode: trade.mode || 'paper',
      lifecycleState: trade.lifecycleState || 'OPEN',
      entryPrice: trade.entryPrice ?? trade.premium,
      highWaterMark: trade.highWaterMark ?? trade.entryPrice ?? trade.premium,
      lotSize: trade.lotSize,
      instrument_token: trade.instrument_token,
      stopLossIndex: trade.stopLossIndex,
      maxPremiumLossPct: trade.maxPremiumLossPct,
      breakevenActivationPct: trade.breakevenActivationPct,
      vixAtEntry: trade.vixAtEntry ?? trade.vix,
      regime: trade.regime,
      expiry: trade.expiry,
      dte: trade.dte,
      entryTag: trade.entryTag,
      submittedAt: trade.submittedAt,
      status: 'OPEN'
    };
    this.trades.push(entry);
    this._save();
    log.info(`📝 Trade logged: ${entry.id} — ${trade.symbol} @ ₹${trade.premium}`);
    return entry.id;
  }

  /** Log a trade exit */
  logExit(tradeId, exitData) {
    const trade = this.trades.find(t => t.id === tradeId);
    if (!trade) {
      log.warn(`Trade ${tradeId} not found`);
      return;
    }

    const entryPrice = trade.entryPrice ?? trade.premium;
    const grossPnl = (exitData.exitPrice - entryPrice) * trade.quantity;
    const charges = optionRoundTripCharges(entryPrice, exitData.exitPrice, trade.quantity);
    const exitTime = exitData.timestamp ? new Date(exitData.timestamp) : new Date();
    trade.exit = {
      timestamp: exitTime.toISOString(),
      exitPrice: exitData.exitPrice,
      exitReason: exitData.reason,
      grossPnl,
      charges,
      pnl: +(grossPnl - charges).toFixed(2),
      pnlPct: ((exitData.exitPrice - entryPrice) / entryPrice * 100).toFixed(1),
      holdingMinutes: Math.round((exitTime.getTime() - new Date(trade.timestamp).getTime()) / 60000)
    };
    trade.status = 'CLOSED';

    this._save();
    log.info(`📝 Trade closed: ${tradeId} — PnL: ₹${trade.exit.pnl.toFixed(0)} (${trade.exit.pnlPct}%)`);
    return trade;
  }

  /** Update a trade in memory and on disk */
  updateTrade(tradeId, updates) {
    const trade = this.trades.find(t => t.id === tradeId);
    if (!trade) return null;
    Object.assign(trade, updates);
    this._save();
    return trade;
  }

  /** Get today's trades */
  getTodayTrades() {
    this._rollDay();
    return this.trades;
  }

  /** Get open trades */
  getOpenTrades() {
    this._rollDay();
    return this.trades.filter(t => t.status === 'OPEN');
  }

  /** Summary stats */
  getSummary() {
    const closed = this.trades.filter(t => t.status === 'CLOSED');
    const wins = closed.filter(t => realisedPnl(t) > 0);
    const losses = closed.filter(t => realisedPnl(t) <= 0);
    const totalPnL = closed.reduce((s, t) => s + realisedPnl(t), 0);

    return {
      totalTrades: this.trades.length,
      openTrades: this.trades.filter(t => t.status === 'OPEN').length,
      closedTrades: closed.length,
      wins: wins.length,
      losses: losses.length,
      winRate: closed.length > 0 ? (wins.length / closed.length * 100).toFixed(1) : '0',
      totalPnL: totalPnL.toFixed(0),
      avgWin: wins.length > 0 ? (wins.reduce((s, t) => s + realisedPnl(t), 0) / wins.length).toFixed(0) : '0',
      avgLoss: losses.length > 0 ? (losses.reduce((s, t) => s + realisedPnl(t), 0) / losses.length).toFixed(0) : '0',
      lastTrades: this.trades.slice(-5).reverse() // Return last 5 trades, newest first
    };
  }
}

export default TradeLogger;
