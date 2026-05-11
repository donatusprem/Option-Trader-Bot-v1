/**
 * Paper Position Monitor v3.0 — Structural Trade Management
 *
 * Implements Module 9 (Trade Management) from intraday_bot_prompt.md:
 *
 *   1. No exit in first 15 minutes (unless SL hit)
 *   2. Trail SL to last confirmed structure swing (not flat %)
 *   3. Exit on 5min candle close against trend direction
 *   4. Hard exit on distribution phase detection
 *   5. Hard exit on VIX spike > 3% intraday
 *   6. Intraday cutoff at 15:20
 */

import { createLogger } from '../utils/logger.js';
import { nowIST } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield, applyProfitLockShield } from './exit-rules.js';
import { ThetaTracker } from '../analytics/theta-tracker.js';
import config from '../../config/default.json' with { type: 'json' };

const log = createLogger('PaperMonitor');

export class PaperPositionMonitor {
  constructor({ kite, marketData, tradeLogger, riskManager, tradeAnalyzer, broadcast = () => {} }) {
    this.kite = kite;
    this.marketData = marketData;
    this.tradeLogger = tradeLogger;
    this.riskManager = riskManager;
    this.tradeAnalyzer = tradeAnalyzer;
    this.broadcast = broadcast;
    this.interval = null;
    this.intervalMs = Number(process.env.PAPER_MONITOR_INTERVAL_MS || 15000);
    this.vixAtEntry = null; // Snapshot VIX when position opened
  }

  start() {
    if (this.interval) return;
    this.interval = setInterval(() => {
      this.checkOpenPositions().catch(error => {
        log.error('Paper monitor check failed', { error: error.message });
      });
    }, this.intervalMs);
    log.info(`Paper monitor started (${this.intervalMs}ms)`);
  }

  stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  async checkOpenPositions() {
    const openTrades = this.tradeLogger.getOpenTrades();
    if (openTrades.length === 0) return [];

    const instruments = openTrades.map(trade => trade.symbol);
    const quotes = await this.kite.getQuotes(instruments);
    const closed = [];

    for (const trade of openTrades) {
      const quote = quotes[trade.symbol];
      if (!quote?.last_price) continue;

      const ltp = quote.last_price;

      // Update high water mark for trailing stop
      if (!trade.highWaterMark || ltp > trade.highWaterMark) {
        this.tradeLogger.updateTrade(trade.id, { highWaterMark: ltp });
        trade.highWaterMark = ltp;
      }

      // Snapshot VIX at entry for spike detection
      if (!this.vixAtEntry) {
        this.vixAtEntry = trade.vix || null;
      }

      const reason = this._exitReason(trade, ltp);
      this.broadcast('paper-position-update', { tradeId: trade.id, symbol: trade.symbol, ltp });

      if (!reason) continue;

      const closedTrade = this.tradeLogger.logExit(trade.id, {
        exitPrice: ltp,
        reason,
        timestamp: new Date().toISOString()
      });

      if (closedTrade?.exit) {
        this.riskManager.closePosition(trade.symbol, closedTrade.exit.pnl);
        this.broadcast('paper-trade-closed', closedTrade);
        // Record trade for learning/analysis
        if (this.tradeAnalyzer) {
          this.tradeAnalyzer.recordTrade({
            ...trade,
            exitPrice: closedTrade.exit.exitPrice,
            pnl: closedTrade.exit.pnl,
            pnlPct: parseFloat(closedTrade.exit.pnlPct),
            holdingMinutes: closedTrade.exit.holdingMinutes,
            exitReason: closedTrade.exit.exitReason
          });
        }
        this.vixAtEntry = null; // Reset for next position
        closed.push(closedTrade);
      }
    }

    return closed;
  }

  /**
   * Delegate to the shared exit-rules module so paper monitor and live
   * lifecycle-manager and backtest all apply the same logic.
   */
  _exitReason(trade, ltp) {
    // Apply breakeven shield in-place (mutates trade.stopLoss once +5%)
    applyBreakevenShield(trade, ltp);

    // Phase 6.0 WS4 — Profit-lock shield (10% peak → 5% floor + tight trail)
    if (config.profitLock?.enabled !== false) {
      applyProfitLockShield(trade, ltp, {
        lockAtPct: config.profitLock?.lockAtPct ?? 10,
        trailPct: config.profitLock?.trailPct ?? 5,
      });
    }

    // Phase 6.0 WS3 — annotate observed theta for telemetry
    try { ThetaTracker.update(trade, ltp, Date.now()); } catch (_) { /* non-fatal */ }

    const entryTime = new Date(trade.timestamp);
    const ageMinutes = (Date.now() - entryTime.getTime()) / 60000;
    const tradeWithVix = trade.vixAtEntry ? trade : { ...trade, vixAtEntry: this.vixAtEntry };

    const exit = evaluateExit(tradeWithVix, {
      worst: ltp,
      best: ltp,
      ageMinutes,
      currentTime: nowIST(),
      currentVix: this.marketData?.data?.indiaVIX || null,
    });

    return exit ? exit.reason : null;
  }
}

export default PaperPositionMonitor;
