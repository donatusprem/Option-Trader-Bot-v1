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
        trade.highWaterMark = ltp; // update in-memory object too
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
        closed.push(closedTrade);
      }
    }

    return closed;
  }

  _exitReason(trade, ltp) {
    if (trade.stopLoss && ltp <= trade.stopLoss) return 'paper-stop-loss';
    if (trade.target && ltp >= trade.target) return 'paper-target';

    // Trailing Stop Loss Logic
    if (trade.trailingStop && trade.highWaterMark) {
      const activationPct = trade.trailingActivationPct || 5; // Default 5% profit to activate
      const profitPct = ((trade.highWaterMark - trade.premium) / trade.premium) * 100;

      if (profitPct >= activationPct) {
        const trailingStopPrice = trade.highWaterMark * (1 - trade.trailingStop / 100);
        if (ltp <= trailingStopPrice) {
          return 'paper-trailing-stop';
        }
      }
    }

    const now = nowIST();
    const mins = now.getHours() * 60 + now.getMinutes();
    if (isMarketOpen() && mins >= 15 * 60 + 20) return 'paper-intraday-cutoff';

    return null;
  }
}

export default PaperPositionMonitor;
