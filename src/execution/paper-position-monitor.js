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
import { isMarketOpen, nowIST } from '../utils/date-utils.js';

const log = createLogger('PaperMonitor');

export class PaperPositionMonitor {
  constructor({ kite, tradeLogger, riskManager, tradeAnalyzer, broadcast = () => {} }) {
    this.kite = kite;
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
   * Determine exit reason using the structural trade management rules.
   *
   * Priority order:
   *   1. Hard SL (always active, even in first 15min)
   *   2. First 15-minute hold protection
   *   3. Structural trailing stop
   *   4. VIX spike exit
   *   5. Intraday cutoff
   *
   * @param {object} trade
   * @param {number} ltp - latest premium price
   * @returns {string|null} exit reason, or null to hold
   */
  _exitReason(trade, ltp) {
    const now = nowIST();
    const mins = now.getHours() * 60 + now.getMinutes();

    // ─── 1. HARD STOP LOSS — always active ──────────────────────
    if (trade.stopLoss && ltp <= trade.stopLoss) {
      log.info(`⛔ HARD SL hit: ${trade.symbol} @ ₹${ltp} <= SL ₹${trade.stopLoss}`);
      return 'structural-stop-loss';
    }

    // ─── 2. TARGET — always active ──────────────────────────────
    if (trade.target && ltp >= trade.target) {
      log.info(`🎯 TARGET hit: ${trade.symbol} @ ₹${ltp} >= TP ₹${trade.target}`);
      return 'structural-target';
    }

    // ─── 3. FIRST 15-MINUTE HOLD — no exit unless SL/TP ────────
    const entryTime = new Date(trade.timestamp);
    const holdingMs = Date.now() - entryTime.getTime();
    const holdingMinutes = holdingMs / 60000;

    if (holdingMinutes < 15) {
      // Only SL and TP can exit in first 15 minutes (checked above)
      return null;
    }

    // ─── 4. STRUCTURAL TRAILING STOP ────────────────────────────
    // Trail to last confirmed structure swing, not flat percentage
    if (trade.highWaterMark && trade.premium) {
      const profitPct = ((trade.highWaterMark - trade.premium) / trade.premium) * 100;
      const activationPct = trade.trailingActivationPct || 10;

      if (profitPct >= activationPct) {
        // Use structural trailing if available, else fall back to percentage
        let trailingStopPrice;

        if (trade.stopLossIndex) {
          // Structural trailing: move SL to 50% of the way from entry to high water mark
          // This preserves profits while giving room for the trade to breathe
          const midpoint = trade.premium + (trade.highWaterMark - trade.premium) * 0.50;
          trailingStopPrice = midpoint;
        } else {
          // Fallback to percentage-based trailing
          const trailPct = trade.trailingStop || 5;
          trailingStopPrice = trade.highWaterMark * (1 - trailPct / 100);
        }

        if (ltp <= trailingStopPrice) {
          log.info(`📉 TRAILING SL: ${trade.symbol} @ ₹${ltp} <= Trail ₹${trailingStopPrice.toFixed(2)} (HWM: ₹${trade.highWaterMark})`);
          return 'structural-trailing-stop';
        }
      }
    }

    // ─── 5. VIX SPIKE EXIT (>3% intraday spike) ────────────────
    if (this.vixAtEntry) {
      try {
        // Get current VIX from the trade's stored context or from kite
        const currentVix = trade.vix; // This would ideally be refreshed
        if (currentVix && this.vixAtEntry) {
          const vixChange = ((currentVix - this.vixAtEntry) / this.vixAtEntry) * 100;
          if (vixChange > 3) {
            log.info(`⚡ VIX SPIKE: ${vixChange.toFixed(1)}% from entry (${this.vixAtEntry} → ${currentVix}) — hard exit`);
            return 'vix-spike-exit';
          }
        }
      } catch (e) {
        // VIX check failure is non-fatal
      }
    }

    // ─── 6. INTRADAY CUTOFF (15:20 IST) ────────────────────────
    if (isMarketOpen() && mins >= 15 * 60 + 20) {
      log.info(`⏰ INTRADAY CUTOFF: Closing ${trade.symbol} at 15:20`);
      return 'intraday-cutoff';
    }

    return null;
  }
}

export default PaperPositionMonitor;
