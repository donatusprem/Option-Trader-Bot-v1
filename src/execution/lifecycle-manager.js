/**
 * Trade Lifecycle Manager v3.0 — State Machine for Robust Execution
 * 
 * Manages the transition of trades through states:
 * PENDING → OPEN → TRAILING → EXIT_PENDING → CLOSED
 */

import { createLogger } from '../utils/logger.js';
import { nowIST } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield, applyProfitLockShield, applyPartialExit, partitionTrade, recalcLevelsFromFill } from './exit-rules.js';
import { ThetaTracker } from '../analytics/theta-tracker.js';
import QLearningAgent from '../analytics/q-learning-agent.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { smcDistPct } from '../indicators/smc.js';
import config from '../../config/default.json' with { type: 'json' };


const log = createLogger('LifecycleManager');

export const TradeState = {
  PENDING: 'PENDING',       // Order sent but not yet filled
  OPEN: 'OPEN',             // Filled, monitoring entry
  TRAILING: 'TRAILING',     // Profit threshold hit, trailing SL active
  EXIT_PENDING: 'EXIT_PENDING', // Exit signal triggered, closing order sent
  CLOSED: 'CLOSED'          // Trade finalized
};

export class TradeLifecycleManager {
  constructor({ kite, marketData, tradeLogger, riskManager, tradeAnalyzer, broadcast = () => {} }) {
    this.kite = kite;
    this.marketData = marketData;
    this.tradeLogger = tradeLogger;
    this.riskManager = riskManager;
    this.tradeAnalyzer = tradeAnalyzer;
    this.broadcast = broadcast;
    this.qAgent = new QLearningAgent();
    // Strictly disable exploration in live/paper execution mode to prevent random exits on real capital
    this.qAgent.eps = 0; 
    
    // Phase 4.5: Q-Learning gated by config (#HIGH-1). Default OFF.
    // Saved Q-table is stale (10-field keys vs current 13-field _stateKey)
    // and untrained agent + eps=0.05 randomly EXIT'd live trades. Re-enable
    // only after pretrain on WFA-validated params produces a current-format
    // Q-table.
    this.useQLearning = !!config.system?.useQLearning;
    if (!this.useQLearning) {
      log.info('Q-Learning DISABLED via config.system.useQLearning. Lifecycle uses exit-rules only.');
    }

    this.monitorInterval = null;

    this.monitorIntervalMs = config.system?.lifecycleTickMs || 1000;
  }

  start() {
    if (this.monitorInterval) return;
    this.monitorInterval = setInterval(() => this._tick(), this.monitorIntervalMs);
    log.info('Trade Lifecycle Manager started');
  }

  stop() {
    if (this.monitorInterval) clearInterval(this.monitorInterval);
    this.monitorInterval = null;
  }

  /**
   * Main state machine tick
   */
  async _tick() {
    const openTrades = this.tradeLogger.getOpenTrades();
    if (openTrades.length === 0) return;

    for (const trade of openTrades) {
      try {
        await this._processTradeState(trade);
      } catch (e) {
        log.error(`Error processing trade ${trade.id}`, { error: e.message });
      }
    }
  }

  async _processTradeState(trade) {
    // Current state of the trade
    const state = trade.lifecycleState || TradeState.OPEN;

    switch (state) {
      case TradeState.PENDING:
        await this._handlePending(trade);
        break;
      case TradeState.OPEN:
        await this._handleOpen(trade);
        break;
      case TradeState.TRAILING:
        await this._handleTrailing(trade);
        break;
      case TradeState.EXIT_PENDING:
        await this._handleExitPending(trade);
        break;
      case TradeState.CLOSED:
        // Should not be in openTrades
        break;
    }
  }

  async _handlePending(trade) {
    // Check order status from Kite
    try {
      const orderHistory = await this.kite.getOrderHistory(trade.orderId);
      const lastStatus = orderHistory[orderHistory.length - 1]?.status;

      if (lastStatus === 'COMPLETE') {
        const actualFill = orderHistory[orderHistory.length - 1].average_price;
        log.info(`Order ${trade.orderId} filled @ ₹${actualFill}. Moving to OPEN.`);

        // Phase 6.0 WS1 — Recalc SL/target from actual fill so percentage
        // relationships survive slippage. Index-level levels untouched.
        const updates = { entryPrice: actualFill, status: 'OPEN' };
        if (config.execution?.recalcLevelsOnFill !== false) {
          if (recalcLevelsFromFill(trade, actualFill)) {
            updates.stopLoss = trade.stopLoss;
            updates.target = trade.target;
            updates.highWaterMark = trade.highWaterMark;
            updates.signalEntryPrice = trade.signalEntryPrice;
            updates.signalStopLoss = trade.signalStopLoss;
            updates.signalTarget = trade.signalTarget;
            log.info(`Levels recalc'd from fill: SL=${trade.stopLoss}, target=${trade.target}`);
          }
        }
        this._transition(trade, TradeState.OPEN, updates);
      } else if (['CANCELLED', 'REJECTED'].includes(lastStatus)) {
        log.warn(`Order ${trade.orderId} failed (${lastStatus}). Closing.`);
        this._transition(trade, TradeState.CLOSED, { status: 'FAILED', reason: lastStatus });
      }
    } catch (e) {
      log.warn(`Failed to check pending order ${trade.orderId}`, { error: e.message });
    }
  }

  async _handleOpen(trade) {
    const ltp = this._getLtp(trade);
    if (!ltp) return;

    // Update HWM
    if (!trade.highWaterMark || ltp > trade.highWaterMark) {
      this.tradeLogger.updateTrade(trade.id, { highWaterMark: ltp });
      trade.highWaterMark = ltp;
    }

    // Breakeven shield (mutates trade.stopLoss in-place once +5%)
    const newSL = applyBreakevenShield(trade, ltp);
    if (newSL != null) {
      this.tradeLogger.updateTrade(trade.id, {
        stopLoss: newSL,
        originalSL: trade.originalSL,
        breakevenShieldActive: true,
      });
      log.info(`🛡️ BREAKEVEN SHIELD: SL moved to ₹${newSL} for ${trade.symbol}`);
    }

    // Phase 6.0 WS4 — Profit-lock shield (10% peak → lock 5% above entry, trail 5%)
    if (config.profitLock?.enabled !== false) {
      const lock = applyProfitLockShield(trade, ltp, {
        lockAtPct: config.profitLock?.lockAtPct ?? 10,
        trailPct: config.profitLock?.trailPct ?? 5,
      });
      if (lock?.activated) {
        this.tradeLogger.updateTrade(trade.id, {
          maxPremiumLossPct: trade.maxPremiumLossPct,
          trailingActivationPct: trade.trailingActivationPct,
          trailingStop: trade.trailingStop,
          profitLockShieldActive: true,
        });
        log.info(`🔒 PROFIT LOCK: floor ₹${lock.floor}, trail ${lock.trailFromHWM}% for ${trade.symbol}`);
      }
    }

    // Phase 9.1 — Partial Exit: when profit ≥ threshold, exit ceil(qty/2) lots now
    // and keep remaining with a tightened trailing stop.
    if (config.partialExit?.enabled !== false) {
      const partialResult = applyPartialExit(trade, ltp, {
        profitThresholdPct: config.partialExit?.profitThresholdPct ?? 15,
        partialFraction: config.partialExit?.partialFraction ?? 0.5,
        tightenTrailToPct: config.partialExit?.tightenTrailToPct ?? 5,
      });
      if (partialResult?.activated) {
        log.info(`📦 PARTIAL EXIT: closing ${partialResult.partialLots} lots @ ₹${ltp.toFixed(2)} for ${trade.symbol}, keeping ${partialResult.remainingLots} lots`);
        const { primary, secondary } = partitionTrade(trade, partialResult.partialLots, ltp, 'partial-exit');

        this.tradeLogger.updateTrade(trade.id, {
          lots: primary.lots,
          quantity: primary.quantity,
          totalCost: primary.totalCost,
          trailingActivationPct: primary.trailingActivationPct,
          trailingStop: primary.trailingStop,
          _partialExitCompleted: true,
        });

        this.broadcast('trade-closed', secondary);
        this.riskManager.closePosition(trade.symbol, secondary.exit.pnl);
        if (this.tradeAnalyzer) {
          this.tradeAnalyzer.recordTrade({
            ...secondary,
            pnl: secondary.exit.pnl,
            exitReason: secondary.exit.reason,
          });
        }
      }
    }

    // Phase 6.0 WS3 — record theta drag for telemetry
    try {
      ThetaTracker.update(trade, ltp, Date.now());
    } catch (_) { /* non-fatal */ }

    // Q-Learning Agent Decision — gated by config.system.useQLearning (#HIGH-1).
    if (this.useQLearning) {
      // v4.3: populate structural features so the agent's VWAP/SMC awareness
      // works in production, not just pre-training.
      const candles = this.marketData?.data?.historicalCandles;
      const vwapState = candles?.length > 10 ? VWAPEngine.calculate(candles) : null;
      const spot = this.marketData?.data?.niftySpot || 0;
      const vwapDistPct = vwapState?.vwap && spot ? ((spot - vwapState.vwap) / vwapState.vwap) * 100 : 0;

      const snap = {
        worst: ltp,
        best: trade.highWaterMark || ltp,
        ageMinutes: (Date.now() - new Date(trade.timestamp).getTime()) / 60000,
        currentVix: this.marketData?.data?.indiaVIX || 15,
        vwapDistPct,
        smcDistPct: smcDistPct(spot, this.marketData?.data?.smc),
      };
      const qAction = this.qAgent.act(trade, snap);

      if (qAction === 'EXIT') {
        await this._triggerExit(trade, ltp, 'q-learning-exit');
        return;
      } else if (qAction === 'TIGHTEN') {
        // Aggressively tighten trail activation or move SL up
        const currentActivation = trade.trailingActivationPct ?? 20;
        const newActivation = Math.max(5, currentActivation - 5);
        this.tradeLogger.updateTrade(trade.id, { trailingActivationPct: newActivation });
        trade.trailingActivationPct = newActivation;
        log.info(`🧠 Q-LEARNING: TIGHTEN action. Reduced activation to ${newActivation}%`);
      }
    }

    // Shared exit rules (Safety Net)
    const exit = this._evaluateExit(trade, ltp);
    if (exit) {
      await this._triggerExit(trade, exit.exitPrice, exit.reason);
      return;
    }


    // Trailing activation transition (HWM-based, same threshold the rules use)
    const profitPct = ((ltp - trade.entryPrice) / trade.entryPrice) * 100;
    if (profitPct >= (trade.trailingActivationPct ?? 10)) {
      log.info(`Profit threshold hit (${profitPct.toFixed(1)}%). Moving to TRAILING.`);
      this._transition(trade, TradeState.TRAILING);
    }
  }

  async _handleTrailing(trade) {
    const ltp = this._getLtp(trade);
    if (!ltp) return;

    if (ltp > trade.highWaterMark) {
      this.tradeLogger.updateTrade(trade.id, { highWaterMark: ltp });
      trade.highWaterMark = ltp;
    }

    // Q-Learning Agent Decision (while trailing) — gated by useQLearning.
    if (this.useQLearning) {
      const trailCandles = this.marketData?.data?.historicalCandles;
      const trailVwap = trailCandles?.length > 10 ? VWAPEngine.calculate(trailCandles) : null;
      const trailSpot = this.marketData?.data?.niftySpot || 0;
      const trailVwapDist = trailVwap?.vwap && trailSpot ? ((trailSpot - trailVwap.vwap) / trailVwap.vwap) * 100 : 0;

      const snap = {
        worst: ltp,
        best: trade.highWaterMark || ltp,
        ageMinutes: (Date.now() - new Date(trade.timestamp).getTime()) / 60000,
        currentVix: this.marketData?.data?.indiaVIX || 15,
        vwapDistPct: trailVwapDist,
        smcDistPct: smcDistPct(trailSpot, this.marketData?.data?.smc),
      };
      const qAction = this.qAgent.act(trade, snap);
      if (qAction === 'EXIT') {
        await this._triggerExit(trade, ltp, 'q-learning-exit-trailing');
        return;
      }
    }

    const exit = this._evaluateExit(trade, ltp);
    if (exit) {
      await this._triggerExit(trade, exit.exitPrice, exit.reason);
    }

  }

  async _handleExitPending(trade) {
    // Verify exit order is filled
    try {
      const orderHistory = await this.kite.getOrderHistory(trade.exitOrderId);
      const lastStatus = orderHistory[orderHistory.length - 1]?.status;

      if (lastStatus === 'COMPLETE') {
        const exitPrice = orderHistory[orderHistory.length - 1].average_price;
        this._finalizeTrade(trade, exitPrice);
      }
    } catch (e) {
      log.warn(`Failed to check exit order ${trade.exitOrderId}`, { error: e.message });
    }
  }

  _getLtp(trade) {
    // Try ticker first
    const instrumentToken = trade.instrument_token;
    if (instrumentToken && this.marketData.data.optionsQuotes.has(instrumentToken)) {
      return this.marketData.data.optionsQuotes.get(instrumentToken).ltp;
    }
    // Fallback to market data map if symbol is used
    return this.marketData.data.optionsQuotes.get(trade.symbol)?.ltp;
  }

  /**
   * Wraps the shared exit-rules module with the live snapshot derived from
   * the current tick. Single source of truth — backtest calls evaluateExit
   * with the same trade shape and gets the same answer.
   */
  _evaluateExit(trade, ltp) {
    const entryTime = new Date(trade.timestamp);
    const ageMinutes = (Date.now() - entryTime.getTime()) / 60000;
    const currentVix = this.marketData?.data?.indiaVIX || null;
    return evaluateExit(trade, {
      worst: ltp,
      best: ltp,
      ageMinutes,
      currentTime: nowIST(),
      currentVix,
    });
  }

  async _triggerExit(trade, ltp, reason) {
    log.info(`Exit triggered for ${trade.symbol}: ${reason} @ ₹${ltp}`);
    
    if (process.env.TRADING_MODE === 'live') {
      try {
        const order = await this.kite.placeOrder({
          exchange: 'NFO',
          tradingsymbol: trade.symbol.replace('NFO:', ''),
          transactionType: 'SELL',
          quantity: trade.quantity,
          product: 'NRML',
          orderType: 'MARKET',
          tag: 'EXIT'
        });
        this._transition(trade, TradeState.EXIT_PENDING, { exitOrderId: order.order_id, exitReason: reason });
      } catch (e) {
        log.error(`Failed to place live exit order for ${trade.symbol}`, { error: e.message });
      }
    } else {
      // Paper Exit
      this._finalizeTrade(trade, ltp, reason);
    }
  }

  _finalizeTrade(trade, exitPrice, reason = null) {
    const finalReason = reason || trade.exitReason || 'market-exit';
    const closedTrade = this.tradeLogger.logExit(trade.id, {
      exitPrice,
      reason: finalReason,
      timestamp: new Date().toISOString()
    });

    this.riskManager.closePosition(trade.symbol, closedTrade.exit.pnl);
    this._transition(trade, TradeState.CLOSED);
    this.broadcast('trade-closed', closedTrade);
    
    if (this.tradeAnalyzer) {
      this.tradeAnalyzer.recordTrade({
        ...trade,
        exitPrice,
        pnl: closedTrade.exit.pnl,
        exitReason: finalReason
      });
    }

    // Q-Learning: Propagate terminal reward with regret context. Gated.
    if (this.useQLearning) {
      const pnlPct = ((exitPrice - trade.entryPrice) / trade.entryPrice) * 100;
      this.qAgent.learn(pnlPct, finalReason, {
        highWaterMark: trade.highWaterMark,
        entryPrice: trade.entryPrice
      });
    }
  }


  _transition(trade, newState, extraData = {}) {
    log.info(`Trade ${trade.id} transition: ${trade.lifecycleState || 'START'} → ${newState}`);
    this.tradeLogger.updateTrade(trade.id, { 
      lifecycleState: newState,
      ...extraData
    });
    trade.lifecycleState = newState;
    Object.assign(trade, extraData);
    this.broadcast('trade-state-change', { tradeId: trade.id, state: newState });
  }
}

export default TradeLifecycleManager;
