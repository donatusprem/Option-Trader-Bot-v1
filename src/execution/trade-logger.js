/**
 * Trade Logger — persistent trade journal with full audit trail.
 * Stores all trades, signals, and P&L to local JSON files.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('TradeLogger');
const TRADES_DIR = path.resolve(__dirname, '../../data/trades');

export class TradeLogger {
  constructor() {
    if (!existsSync(TRADES_DIR)) {
      mkdirSync(TRADES_DIR, { recursive: true });
    }
    this.todayFile = path.join(TRADES_DIR, `${new Date().toISOString().split('T')[0]}.json`);
    this.trades = this._load();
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

    const exitTime = exitData.timestamp ? new Date(exitData.timestamp) : new Date();
    trade.exit = {
      timestamp: exitTime.toISOString(),
      exitPrice: exitData.exitPrice,
      exitReason: exitData.reason,
      pnl: (exitData.exitPrice - trade.premium) * trade.quantity,
      pnlPct: ((exitData.exitPrice - trade.premium) / trade.premium * 100).toFixed(1),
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
    return this.trades;
  }

  /** Get open trades */
  getOpenTrades() {
    return this.trades.filter(t => t.status === 'OPEN');
  }

  /** Summary stats */
  getSummary() {
    const closed = this.trades.filter(t => t.status === 'CLOSED');
    const wins = closed.filter(t => t.exit?.pnl > 0);
    const losses = closed.filter(t => t.exit?.pnl <= 0);
    const totalPnL = closed.reduce((s, t) => s + (t.exit?.pnl || 0), 0);

    return {
      totalTrades: this.trades.length,
      openTrades: this.trades.filter(t => t.status === 'OPEN').length,
      closedTrades: closed.length,
      wins: wins.length,
      losses: losses.length,
      winRate: closed.length > 0 ? (wins.length / closed.length * 100).toFixed(1) : '0',
      totalPnL: totalPnL.toFixed(0),
      avgWin: wins.length > 0 ? (wins.reduce((s, t) => s + t.exit.pnl, 0) / wins.length).toFixed(0) : '0',
      avgLoss: losses.length > 0 ? (losses.reduce((s, t) => s + t.exit.pnl, 0) / losses.length).toFixed(0) : '0',
      lastTrades: this.trades.slice(-5).reverse() // Return last 5 trades, newest first
    };
  }
}

export default TradeLogger;
