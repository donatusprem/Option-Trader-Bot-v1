/**
 * Trade Lifecycle Manager v3.0 — State Machine for Robust Execution
 * 
 * Manages the transition of trades through states:
 * PENDING → OPEN → TRAILING → EXIT_PENDING → CLOSED
 */

import { createLogger } from '../utils/logger.js';
import { nowIST } from '../utils/date-utils.js';
import { evaluateExit, applyBreakevenShield, applyProfitLockShield, applyPartialExit, partitionTrade, recalcLevelsFromFill } from './exit-rules.js';
import { LiveOrderGateway } from './live-order-gateway.js';
import { optionRoundTripCharges } from '../utils/charges.js';
import { ThetaTracker } from '../analytics/theta-tracker.js';
import QLearningAgent from '../analytics/q-learning-agent.js';
import { VWAPEngine } from '../indicators/vwap.js';
import { smcDistPct } from '../indicators/smc.js';
import config from '../../config/default.json' with { type: 'json' };


const log = createLogger('LifecycleManager');

const ENTRY_TIMEOUT_MS = 30000;
const EXIT_TIMEOUT_MS = 15000;
const GTT_POLL_MS = 5000;

/** Real or paper is fixed when the trade opens, not by what the dashboard toggle says later. */
export const isLive = trade => trade.mode === 'live';

export const TradeState = {
  PENDING: 'PENDING',       // Order sent but not yet filled
  OPEN: 'OPEN',             // Filled, monitoring entry
  TRAILING: 'TRAILING',     // Profit threshold hit, trailing SL active
  EXIT_PENDING: 'EXIT_PENDING', // Exit signal triggered, closing order sent
  CLOSED: 'CLOSED'          // Trade finalized
};

export class TradeLifecycleManager {
  constructor({ kite, marketData, tradeLogger, riskManager, tradeAnalyzer, broadcast = () => {}, now = nowIST }) {
    this.kite = kite;
    this.orders = new LiveOrderGateway(kite);
    this.now = now;
    this._ticking = false;
    this._exiting = new Set();
    this._lastGttCheck = new Map();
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
    if (this._ticking) return; // a slow broker call must not let two ticks act on one trade
    this._ticking = true;
    try {
      for (const trade of this.tradeLogger.getOpenTrades()) {
        try {
          await this._processTradeState(trade);
        } catch (e) {
          log.error(`Error processing trade ${trade.id}`, { error: e.message });
        }
      }
    } finally {
      this._ticking = false;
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

  /** Record a paper trade, filled at the ask like a real market buy. */
  openPaper(rec) {
    const quote = this._quote(rec);
    recalcLevelsFromFill(rec, quote?.askPrice || quote?.ltp || rec.entryPrice);
    rec.totalCost = rec.entryPrice * rec.quantity;
    const id = this.tradeLogger.logEntry({ ...rec, mode: 'paper', lifecycleState: TradeState.OPEN });
    this.riskManager.addPosition(rec);
    return id;
  }

  /**
   * Send a real buy. The trade is journalled as PENDING before the order goes out and only
   * becomes a position once the broker confirms a fill.
   */
  async openLive(rec) {
    const entryTag = this.orders.newTag('B');
    const id = this.tradeLogger.logEntry({
      ...rec, mode: 'live', lifecycleState: TradeState.PENDING, entryTag, submittedAt: Date.now(),
    });
    const trade = this.tradeLogger.updateTrade(id, {});
    this.riskManager.addPosition(rec);
    try {
      const orderId = await this.orders.placeMarket({ symbol: rec.symbol, side: 'BUY', quantity: rec.quantity, tag: entryTag });
      this.tradeLogger.updateTrade(id, { orderId });
    } catch (e) {
      if (e.unknown) log.error(`Buy status unknown for ${rec.symbol}, will look it up by tag`, { error: e.message });
      else this._failEntry(trade, e.message);
    }
    return id;
  }

  _failEntry(trade, reason) {
    log.warn(`Buy failed for ${trade.symbol}: ${reason}`);
    this._transition(trade, TradeState.CLOSED, { status: 'FAILED', reason });
    this.riskManager.releasePosition(trade.symbol);
    this.broadcast('trade-error', { trade, error: reason });
  }

  async _handlePending(trade) {
    const timedOut = Date.now() - (trade.submittedAt || 0) > ENTRY_TIMEOUT_MS;
    try {
      if (!trade.orderId) {
        const found = await this.orders.findByTag(trade.entryTag);
        if (!found) {
          if (timedOut) this._failEntry(trade, 'order never reached the broker');
          return;
        }
        this.tradeLogger.updateTrade(trade.id, { orderId: found.order_id });
      }

      const order = await this.orders.orderState(trade.orderId);
      if (order.status === 'COMPLETE' || (order.dead && order.filled > 0)) {
        await this._onFilled(trade, order);
      } else if (order.dead) {
        this._failEntry(trade, order.message || order.status);
      } else if (timedOut) {
        log.warn(`Buy ${trade.orderId} not filled in time, cancelling`);
        await this.kite.cancelOrder(trade.orderId);
      }
    } catch (e) {
      log.warn(`Failed to check pending order ${trade.orderId}`, { error: e.message });
    }
  }

  async _onFilled(trade, { filled, price }) {
    const updates = { status: 'OPEN', entryPrice: price, highWaterMark: price };
    if (config.execution?.recalcLevelsOnFill !== false && recalcLevelsFromFill(trade, price)) {
      for (const k of ['stopLoss', 'target', 'signalEntryPrice', 'signalStopLoss', 'signalTarget']) updates[k] = trade[k];
    }
    if (filled && filled !== trade.quantity) {
      log.warn(`Partial fill: ${filled}/${trade.quantity} of ${trade.symbol}`);
      updates.quantity = filled;
      updates.lots = Math.max(1, Math.floor(filled / (trade.lotSize || filled)));
    }
    updates.totalCost = price * (updates.quantity ?? trade.quantity);
    this._transition(trade, TradeState.OPEN, updates);
    log.info(`Filled ${trade.symbol} @ ₹${price}: SL=${trade.stopLoss}, target=${trade.target}`);
    await this._ensureBackupStop(trade);
  }

  async _ensureBackupStop(trade) {
    if (trade.gttId || trade.exitWanted || Date.now() < (trade.gttRetryAt || 0)) return;
    try {
      this.tradeLogger.updateTrade(trade.id, { gttId: await this.orders.placeBackupStop(trade, this._getLtp(trade)) });
    } catch (e) {
      log.error(`No exchange stop for ${trade.symbol}, relying on the bot's own stop`, { error: e.message });
      this.tradeLogger.updateTrade(trade.id, { gttRetryAt: Date.now() + 30000 });
    }
  }

  /** Live housekeeping before the exit rules. Returns true when this tick is already dealt with. */
  async _syncLive(trade) {
    if (trade.exitWanted) {
      await this.exitTrade(trade, trade.exitWanted);
      return true;
    }
    await this._ensureBackupStop(trade);
    if (trade.gttId && Date.now() - (this._lastGttCheck.get(trade.id) || 0) > GTT_POLL_MS) {
      this._lastGttCheck.set(trade.id, Date.now());
      try {
        if ((await this.orders.backupStopState(trade.gttId)).fired) {
          await this.exitTrade(trade, 'exchange-stop');
          return true;
        }
      } catch (e) {
        log.warn(`Could not check exchange stop for ${trade.symbol}`, { error: e.message });
      }
    }
    return false;
  }

  async _handleOpen(trade) {
    if (isLive(trade) && await this._syncLive(trade)) return;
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
    // and keep remaining with a tightened trailing stop. Paper only: nothing here sends a
    // real sell or resizes the exchange stop, so booking it live would be fiction.
    if (!isLive(trade) && config.partialExit?.enabled !== false) {
      const partialResult = applyPartialExit(trade, ltp, {
        profitThresholdPct: config.partialExit?.profitThresholdPct ?? 15,
        partialFraction: config.partialExit?.partialFraction ?? 0.5,
        tightenTrailToPct: config.partialExit?.tightenTrailToPct ?? 5,
      });
      if (partialResult?.activated) {
        log.info(`📦 PARTIAL EXIT: closing ${partialResult.partialLots} lots @ ₹${ltp.toFixed(2)} for ${trade.symbol}, keeping ${partialResult.remainingLots} lots`);
        const fill = Math.min(ltp, this._quote(trade)?.bidPrice || ltp);
        const { primary, secondary } = partitionTrade(trade, partialResult.partialLots, fill, 'partial-exit');
        secondary.exit.charges = optionRoundTripCharges(trade.entryPrice, fill, secondary.quantity);
        secondary.exit.pnl = +(secondary.exit.pnl - secondary.exit.charges).toFixed(2);
        const remainingCost = trade.entryPrice * primary.quantity;

        this.tradeLogger.updateTrade(trade.id, {
          lots: primary.lots,
          quantity: primary.quantity,
          totalCost: remainingCost,
          partialExits: [...(trade.partialExits || []), { ...secondary.exit, quantity: secondary.quantity }],
          trailingActivationPct: primary.trailingActivationPct,
          trailingStop: primary.trailingStop,
          _partialExitCompleted: true,
        });

        this.broadcast('trade-closed', secondary);
        this.riskManager.recordPartialExit(trade.symbol, secondary.exit.pnl, remainingCost);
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
    if (isLive(trade) && await this._syncLive(trade)) return;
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
    try {
      const order = await this.orders.orderState(trade.exitOrderId);
      if (order.status === 'COMPLETE' || order.dead) {
        this._bookFill(trade, order.filled, order.price);
        if (this._remaining(trade) <= 0) {
          this._finalizeTrade(trade, trade.exitValue / trade.exitFilled);
          return;
        }
        if (order.dead) log.error(`Sell ${trade.exitOrderId} ${order.status}: ${order.message || ''}. Retrying.`);
        this._transition(trade, TradeState.OPEN, { exitOrderId: null, exitTag: null });
      } else if (Date.now() - (trade.exitSubmittedAt || 0) > EXIT_TIMEOUT_MS) {
        log.warn(`Sell ${trade.exitOrderId} not filled in time, cancelling to re-price`);
        await this.kite.cancelOrder(trade.exitOrderId);
      }
    } catch (e) {
      log.warn(`Failed to check exit order ${trade.exitOrderId}`, { error: e.message });
    }
  }

  _bookFill(trade, quantity, price) {
    if (!(quantity > 0)) return;
    this.tradeLogger.updateTrade(trade.id, {
      exitFilled: (trade.exitFilled || 0) + quantity,
      exitValue: (trade.exitValue || 0) + quantity * price,
    });
  }

  _remaining(trade) {
    return trade.quantity - (trade.exitFilled || 0);
  }

  _quote(trade) {
    const quotes = this.marketData?.data?.optionsQuotes;
    return quotes?.get(trade.instrument_token) || quotes?.get(trade.symbol) || null;
  }

  _getLtp(trade) {
    return this._quote(trade)?.ltp;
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
    const spot = this.marketData?.data?.niftySpot || undefined;
    return evaluateExit(trade, {
      worst: ltp,
      best: ltp,
      spotWorst: spot, // the index stop, as in the backtest
      spotBest: spot,
      ageMinutes,
      currentTime: this.now(),
      currentVix,
    });
  }

  async _triggerExit(trade, price, reason) {
    log.info(`Exit triggered for ${trade.symbol}: ${reason} @ ₹${price}`);
    await this.exitTrade(trade, reason, price);
  }

  /** Close a trade. Safe to call from several places at once: only one exit runs per trade. */
  async exitTrade(trade, reason, price = null) {
    if (this._exiting.has(trade.id) || trade.status !== 'OPEN') return;
    this._exiting.add(trade.id);
    try {
      if (isLive(trade)) {
        await this._sellLive(trade, reason);
      } else {
        // Paper sells at the bid, and never better than the market is offering.
        const quote = this._quote(trade);
        const market = quote?.bidPrice || quote?.ltp || price || trade.entryPrice;
        this._finalizeTrade(trade, price == null ? market : Math.min(price, market), reason);
      }
    } catch (e) {
      log.error(`Exit not sent for ${trade.symbol}, will retry`, { error: e.message });
      this.broadcast('trade-error', { trade, error: `Exit not sent: ${e.message}` });
    } finally {
      this._exiting.delete(trade.id);
    }
  }

  async _sellLive(trade, reason) {
    if ([TradeState.PENDING, TradeState.EXIT_PENDING].includes(trade.lifecycleState)) return;
    if (Date.now() < (trade.nextExitAt || 0)) return;
    this.tradeLogger.updateTrade(trade.id, { exitWanted: reason });

    // An earlier attempt may have reached the broker even though we never heard back.
    if (trade.exitTag) {
      const earlier = await this.orders.findByTag(trade.exitTag);
      if (earlier) {
        this._transition(trade, TradeState.EXIT_PENDING, { exitOrderId: earlier.order_id, exitReason: reason });
        return;
      }
    }

    // 1. Take the exchange stop out of the way, booking anything it already sold.
    const stop = await this.orders.releaseBackupStop(trade.gttId);
    if (!stop.clear) return;
    this._bookFill(trade, stop.sold, stop.price);
    this.tradeLogger.updateTrade(trade.id, { gttId: null });
    if (this._remaining(trade) <= 0) {
      this._finalizeTrade(trade, trade.exitValue / trade.exitFilled, 'exchange-stop');
      return;
    }

    // 2. Sell only what the account really holds.
    const { held, free, lastSellPrice } = await this.orders.sellable(trade.symbol);
    if (held <= 0) {
      log.warn(`${trade.symbol} is no longer in the account; closing the record without selling`);
      this._bookFill(trade, this._remaining(trade), lastSellPrice || this._getLtp(trade) || trade.entryPrice);
      this._finalizeTrade(trade, trade.exitValue / trade.exitFilled, 'closed-outside-bot');
      return;
    }
    if (free <= 0) throw new Error('another sell order for this contract is still open');

    const attempts = (trade.exitAttempts || 0) + 1;
    const exitTag = this.orders.newTag('S');
    this.tradeLogger.updateTrade(trade.id, {
      exitTag, exitAttempts: attempts, exitSubmittedAt: Date.now(),
      nextExitAt: attempts >= 3 ? Date.now() + Math.min(60000, 5000 * 2 ** (attempts - 3)) : 0,
    });
    let exitOrderId;
    try {
      exitOrderId = await this.orders.placeMarket({
        symbol: trade.symbol, side: 'SELL', quantity: Math.min(this._remaining(trade), free), tag: exitTag,
      });
    } catch (e) {
      // Leave time for an order that did get through to appear before we look for it and retry.
      this.tradeLogger.updateTrade(trade.id, { nextExitAt: Math.max(trade.nextExitAt, Date.now() + 5000) });
      throw e;
    }
    this._transition(trade, TradeState.EXIT_PENDING, { exitOrderId, exitReason: reason });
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
