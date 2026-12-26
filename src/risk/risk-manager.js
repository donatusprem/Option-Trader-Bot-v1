/**
 * Risk Manager — central gate that validates every trade against
 * circuit breakers, position limits, and capital constraints.
 */

import { createLogger } from '../utils/logger.js';
import { realisedPnl } from '../execution/trade-logger.js';
import riskConfig from '../../config/risk.json' with { type: 'json' };

const log = createLogger('RiskManager');
const cfg = riskConfig;

export class RiskManager {
  constructor() {
    this.dailyPnL = 0;
    this.weeklyPnL = 0;
    this.monthlyPnL = 0;
    this.consecutiveLosses = 0;
    this.openPositions = [];
    this.halted = false;
    this.haltReason = null;
    this.cooldownUntil = null;
    this.tradeLog = [];
    this.startingCapital = 100000; // Scaled for Professional Simulation (1L)
    this.lastWeeklyReset = new Date().toISOString().split('T')[0];
    this.lastMonthlyReset = new Date().toISOString().split('T')[0];
    this.dailyTradeCount = 0;
    this.lastDailyReset = new Date().toISOString().split('T')[0];

    // Config overrides from environment
    // Allow unlimited concurrent positions unless explicitly configured
    this.maxConcurrentPositions = process.env.MAX_CONCURRENT_POSITIONS ? parseInt(process.env.MAX_CONCURRENT_POSITIONS) : (cfg.positionLimits.maxConcurrentPositions || Infinity);
    this.maxTradesPerDay = process.env.MAX_TRADES_PER_DAY ? parseInt(process.env.MAX_TRADES_PER_DAY) : (cfg.positionLimits.maxTradesPerDay || 3);
  }

  /**
   * Sync today's trade count from persisted trade log on startup.
   * Prevents the 1-trade/day gate from resetting when bot restarts mid-session.
   */
  syncTodayTradeCount(todayTrades = []) {
    this.dailyTradeCount = todayTrades.length;
    if (todayTrades.length > 0) {
      log.info(`Synced daily trade count from disk: ${todayTrades.length} trade(s) already placed today`);
    }
  }

  /**
   * Rebuild positions and running losses from the trade journal, so a restart
   * cannot forget an open position or reset a loss limit.
   */
  restore(tradeLogger) {
    const today = this.getISTDate();
    const day = new Date(`${today}T00:00:00Z`);
    const monday = new Date(day);
    monday.setUTCDate(day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
    const weekStart = monday.toISOString().slice(0, 10);
    const monthStart = `${today.slice(0, 7)}-01`;
    const total = trades => trades.reduce((s, t) => s + realisedPnl(t), 0);

    const todayTrades = tradeLogger.getTodayTrades();
    this.dailyPnL = todayTrades.reduce((s, t) => s + realisedPnl(t), 0);
    this.weeklyPnL = total(tradeLogger.getClosedSince(weekStart));
    this.monthlyPnL = total(tradeLogger.getClosedSince(monthStart));
    this.lastDailyReset = today;
    this.lastWeeklyReset = this.lastMonthlyReset = new Date().toISOString().split('T')[0];

    this.consecutiveLosses = 0;
    for (const t of todayTrades.filter(t => t.status === 'CLOSED')) {
      this.consecutiveLosses = realisedPnl(t) < 0 ? this.consecutiveLosses + 1 : 0;
    }
    this.openPositions = tradeLogger.getOpenTrades().map(t => ({
      symbol: t.symbol, cost: t.totalCost || 0, entryTime: new Date(t.timestamp).getTime(), id: t.orderId,
    }));
    this.syncTodayTradeCount(todayTrades.filter(t => !t.carriedFrom));
  }

  /** New IST day: clear the day's count and loss, and lift a daily-loss halt (weekly/monthly halts stay). */
  _rollDay() {
    const today = this.getISTDate();
    if (this.lastDailyReset === today) return;
    this.dailyTradeCount = 0;
    this.dailyPnL = 0;
    this.lastDailyReset = today;
    if (this.halted && this.haltReason?.startsWith('Daily')) this.resume();
  }

  /**
   * Returns current date string in IST (Asia/Kolkata) timezone.
   * Fixes bug where 3:30–3:50 AM UTC (9:00–9:20 AM IST) would reset daily counter.
   * Format: YYYY-MM-DD
   */
  getISTDate() {
    const istTime = new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    // en-IN returns "DD/MM/YYYY"
    const [day, month, year] = istTime.split('/');
    return `${year}-${month}-${day}`;
  }

  /** Check and perform periodic resets */
  checkPeriodicResets() {
    const now = new Date();
    const today = now.toISOString().split('T')[0];

    // Weekly reset: Check if it's Monday and we haven't reset this week
    if (now.getDay() === 1 && this.lastWeeklyReset !== today) {
      this.resetWeekly();
      this.lastWeeklyReset = today;
    }

    // Monthly reset: Check if it's the 1st of the month
    if (now.getDate() === 1 && this.lastMonthlyReset !== today) {
      this.resetMonthly();
      this.lastMonthlyReset = today;
    }
  }

  /** Calculate current free margin (Total - Deployed) */
  getAvailableMargin() {
    const deployed = this.openPositions.reduce((s, p) => s + p.cost, 0);
    // Realized equity = Starting + Daily PnL
    const totalEquity = this.startingCapital + this.dailyPnL;
    return Math.max(0, totalEquity - deployed);
  }

  /**
   * Validate a trade recommendation against all risk rules.
   * @param {object} trade - trade recommendation from strategy
   * @param {number} availableCapital - current available margin
   * @param {number} vix - current India VIX
   * @returns {object} { approved, reason, adjustedTrade }
   */
  validate(trade, availableCapital, vix = null, adaptations = null) {
    const checks = [];
    this._rollDay();

    // Bug fix #3: Account for in-flight losses from trades currently exiting
    // Prevents overleverage when a losing trade is being closed simultaneously
    const inFlightLoss = trade.inFlightLoss || 0;

    // 1. System halt check
    if (this.halted) {
      log.warn(`Trade REJECTED: System HALTED — ${this.haltReason}`);
      return { approved: false, reason: `System HALTED: ${this.haltReason}`, checks };
    }

    // 2. Cooldown check
    if (this.cooldownUntil && Date.now() < this.cooldownUntil) {
      const remaining = Math.ceil((this.cooldownUntil - Date.now()) / 60000);
      log.warn(`Trade REJECTED: Cooldown active (${remaining} min)`);
      return { approved: false, reason: `Cooldown active: ${remaining} min remaining`, checks };
    }

    // 3. Daily loss circuit breaker
    const dailyLossPct = Math.abs(Math.min(0, this.dailyPnL)) / this.startingCapital * 100;
    if (dailyLossPct >= cfg.circuitBreakers.maxDailyLossPct) {
      this.halt(`Daily loss limit hit: ${dailyLossPct.toFixed(1)}%`);
      checks.push({ rule: 'Daily Loss', status: 'FAIL', value: `${dailyLossPct.toFixed(1)}%`, limit: `${cfg.circuitBreakers.maxDailyLossPct}%` });
      return { approved: false, reason: 'Daily loss limit breached', checks };
    }
    checks.push({ rule: 'Daily Loss', status: 'PASS', value: `${dailyLossPct.toFixed(1)}%`, limit: `${cfg.circuitBreakers.maxDailyLossPct}%` });

    // 4. Weekly loss circuit breaker
    const weeklyLossPct = Math.abs(Math.min(0, this.weeklyPnL)) / this.startingCapital * 100;
    if (weeklyLossPct >= cfg.circuitBreakers.maxWeeklyLossPct) {
      this.halt(`Weekly loss limit hit: ${weeklyLossPct.toFixed(1)}%`);
      checks.push({ rule: 'Weekly Loss', status: 'FAIL', value: `${weeklyLossPct.toFixed(1)}%`, limit: `${cfg.circuitBreakers.maxWeeklyLossPct}%` });
      return { approved: false, reason: 'Weekly loss limit breached', checks };
    }
    checks.push({ rule: 'Weekly Loss', status: 'PASS', value: `${weeklyLossPct.toFixed(1)}%`, limit: `${cfg.circuitBreakers.maxWeeklyLossPct}%` });

    // 4b. Monthly loss circuit breaker
    const monthlyLossPct = Math.abs(Math.min(0, this.monthlyPnL)) / this.startingCapital * 100;
    if (monthlyLossPct >= cfg.circuitBreakers.maxMonthlyLossPct) {
      this.halt(`Monthly loss limit hit: ${monthlyLossPct.toFixed(1)}%`);
      checks.push({ rule: 'Monthly Loss', status: 'FAIL', value: `${monthlyLossPct.toFixed(1)}%`, limit: `${cfg.circuitBreakers.maxMonthlyLossPct}%` });
      return { approved: false, reason: 'Monthly loss limit breached', checks };
    }

    // 5. Consecutive losses
    if (this.consecutiveLosses >= cfg.circuitBreakers.maxConsecutiveLosses) {
      this.cooldownUntil = Date.now() + cfg.circuitBreakers.cooldownMinutes * 60000;
      checks.push({ rule: 'Consecutive Losses', status: 'FAIL', value: this.consecutiveLosses, limit: cfg.circuitBreakers.maxConsecutiveLosses });
      return { approved: false, reason: `${this.consecutiveLosses} consecutive losses — cooldown activated`, checks };
    }
    checks.push({ rule: 'Consecutive Losses', status: 'PASS', value: this.consecutiveLosses, limit: cfg.circuitBreakers.maxConsecutiveLosses });

    // 6. Position limit (Adaptive)
    const maxConcurrent = Math.min(adaptations?.maxConcurrentPositions || Infinity, this.maxConcurrentPositions);
    if (this.openPositions.length >= maxConcurrent) {
      log.warn(`Trade REJECTED: Max concurrent positions reached (${maxConcurrent})`);
      checks.push({ rule: 'Position Limit', status: 'FAIL', value: this.openPositions.length, limit: maxConcurrent });
      return { approved: false, reason: `Max concurrent positions reached (${maxConcurrent})`, checks };
    }
    if (trade.symbol && this.openPositions.some(p => p.symbol === trade.symbol)) {
      checks.push({ rule: 'Duplicate Position', status: 'FAIL', value: trade.symbol, limit: 1 });
      return { approved: false, reason: `A position in ${trade.symbol} is already open`, checks };
    }
    checks.push({ rule: 'Position Limit', status: 'PASS', value: this.openPositions.length, limit: maxConcurrent });

    // 6b. Daily trade count (reset by _rollDay on each new IST day)
    const todayStr = this.getISTDate();
    const maxDailyTrades = this.maxTradesPerDay;
    if (this.dailyTradeCount >= maxDailyTrades) {
      checks.push({ rule: 'Daily Trades', status: 'FAIL', value: this.dailyTradeCount, limit: maxDailyTrades });
      return { approved: false, reason: `Daily trade limit reached (IST date=${todayStr}, trades=${this.dailyTradeCount}/${maxDailyTrades})`, checks };
    }
    checks.push({ rule: 'Daily Trades', status: 'PASS', value: this.dailyTradeCount, limit: maxDailyTrades });

    // 7. In-flight loss proximity check (Bug fix #3)
    // If a trade currently being exited is losing, that loss hasn't yet hit dailyPnL.
    // Deduct it from the remaining daily budget to prevent silent overleverage.
    if (inFlightLoss > 0) {
      const dailyLossLimit = this.startingCapital * (cfg.circuitBreakers.maxDailyLossPct / 100);
      const currentLoss = Math.abs(Math.min(0, this.dailyPnL));
      const dailyBudgetRemaining = dailyLossLimit - (currentLoss + inFlightLoss);
      const newTradeCost = trade.totalCost || (trade.premium * trade.quantity);
      if (dailyBudgetRemaining < newTradeCost) {
        checks.push({
          rule: 'In-Flight Loss Proximity',
          status: 'FAIL',
          value: `₹${(currentLoss + inFlightLoss).toFixed(0)} used`,
          limit: `₹${dailyLossLimit.toFixed(0)}`
        });
        return {
          approved: false,
          reason: `Daily loss proximity: ${((currentLoss + inFlightLoss) / dailyLossLimit * 100).toFixed(1)}% ` +
            `used after in-flight losses (current=₹${currentLoss.toFixed(0)}, in-flight=₹${inFlightLoss.toFixed(0)}, max-risk=₹${newTradeCost.toFixed(0)})`,
          checks
        };
      }
      checks.push({ rule: 'In-Flight Loss Proximity', status: 'PASS', value: `₹${(currentLoss + inFlightLoss).toFixed(0)} used`, limit: `₹${dailyLossLimit.toFixed(0)}` });
    }

    // 7b. Capital check
    const tradeCost = trade.totalCost || (trade.premium * trade.quantity);
    if (tradeCost > availableCapital) {
      log.warn(`Trade REJECTED: Insufficient capital. Need ₹${tradeCost.toFixed(0)}, Have ₹${availableCapital.toFixed(0)}`);
      checks.push({ rule: 'Capital', status: 'FAIL', value: `₹${tradeCost.toFixed(0)}`, limit: `₹${availableCapital.toFixed(0)}` });
      return { approved: false, reason: `Insufficient capital: need ₹${tradeCost.toFixed(0)}, have ₹${availableCapital.toFixed(0)}`, checks };
    }
    checks.push({ rule: 'Capital', status: 'PASS', value: `₹${tradeCost.toFixed(0)}`, limit: `₹${availableCapital.toFixed(0)}` });

    // 8. Max capital deployed (Dynamic based on capital size)
    const totalDeployed = this.openPositions.reduce((s, p) => s + p.cost, 0) + tradeCost;
    const deployedPct = totalDeployed / this.startingCapital * 100;
    
    let limitPct = cfg.positionLimits.maxCapitalDeployedPct;
    if (this.startingCapital <= 20000) {
      limitPct = 90; // Small capital (<=20k): allow aggressive utilization to build account
    } else if (this.startingCapital <= 50000) {
      limitPct = 75; // Growing capital: start tapering it down
    } else if (this.startingCapital > 100000) {
      limitPct = Math.min(limitPct, 50); // Large capital: strictly preserve wealth, max 50%
    }

    if (deployedPct > limitPct) {
      checks.push({ rule: 'Max Deployed', status: 'FAIL', value: `${deployedPct.toFixed(1)}%`, limit: `${limitPct}%` });
      return { approved: false, reason: `Would deploy ${deployedPct.toFixed(1)}% of capital — exceeds dynamic limit of ${limitPct}%`, checks };
    }
    checks.push({ rule: 'Max Deployed', status: 'PASS', value: `${deployedPct.toFixed(1)}%`, limit: `${limitPct}%` });

    // 9. VIX check (for awareness, not blocking for buy)
    if (vix && vix > cfg.circuitBreakers.vixHaltThreshold) {
      checks.push({ rule: 'VIX Alert', status: 'WARN', value: vix, limit: cfg.circuitBreakers.vixHaltThreshold });
      log.warn(`VIX at ${vix} — elevated risk environment`);
    }

    // ALL PASSED
    log.info('Trade APPROVED by risk manager', {
      cost: tradeCost,
      positions: this.openPositions.length,
      dailyPnL: this.dailyPnL
    });

    return { approved: true, reason: 'All risk checks passed', checks };
  }

  /** Record a new position opening */
  addPosition(position) {
    this.openPositions.push({
      symbol: position.symbol,
      cost: position.totalCost || position.premium * position.quantity,
      entryTime: Date.now(),
      id: position.orderId
    });
    this.dailyTradeCount++;
    log.info(`Position added. Open: ${this.openPositions.length}, today: ${this.dailyTradeCount}`);
  }

  /** Drop a position whose buy never filled. */
  releasePosition(symbol) {
    this.openPositions = this.openPositions.filter(p => p.symbol !== symbol);
  }

  /** Book profit on part of a position; the rest stays open. */
  recordPartialExit(symbol, pnl, remainingCost) {
    const position = this.openPositions.find(p => p.symbol === symbol);
    if (position) position.cost = remainingCost;
    this.dailyPnL += pnl;
    this.weeklyPnL += pnl;
    this.monthlyPnL += pnl;
  }

  /** Record a position close and PnL */
  closePosition(symbol, pnl) {
    this.openPositions = this.openPositions.filter(p => p.symbol !== symbol);
    this.dailyPnL += pnl;
    this.weeklyPnL += pnl;
    this.monthlyPnL += pnl;

    if (pnl < 0) {
      this.consecutiveLosses++;
    } else {
      this.consecutiveLosses = 0;
    }

    this.tradeLog.push({ symbol, pnl, time: Date.now() });
    log.info(`Position closed: ${symbol}, PnL: ₹${pnl.toFixed(0)}, Daily: ₹${this.dailyPnL.toFixed(0)}`);
  }

  /** Halt the system */
  halt(reason) {
    this.halted = true;
    this.haltReason = reason;
    log.error(`⛔ SYSTEM HALTED: ${reason}`);
  }

  /** Resume after halt */
  resume() {
    this.halted = false;
    this.haltReason = null;
    this.cooldownUntil = null;
    log.info('System resumed');
  }

  /** Reset daily counters (call at market open) */
  resetDaily() {
    this.dailyPnL = 0;
    log.info('Daily PnL counter reset');
  }

  /** Reset weekly counters (call Monday morning) */
  resetWeekly() {
    this.weeklyPnL = 0;
    this.consecutiveLosses = 0;
    this.cooldownUntil = null;
    if (this.halted && this.haltReason?.includes('Weekly')) {
      this.resume();
    }
    log.info('Weekly counters reset');
  }

  /** Reset monthly counters (call on 1st of month) */
  resetMonthly() {
    this.monthlyPnL = 0;
    if (this.halted && this.haltReason?.includes('Monthly')) {
      this.resume();
    }
    log.info('Monthly counters reset');
  }

  /** Get risk dashboard data */
  getStatus() {
    return {
      halted: this.halted,
      haltReason: this.haltReason,
      dailyPnL: this.dailyPnL,
      weeklyPnL: this.weeklyPnL,
      monthlyPnL: this.monthlyPnL,
      consecutiveLosses: this.consecutiveLosses,
      openPositions: this.openPositions.length,
      maxPositions: cfg.positionLimits.maxConcurrentPositions,
      cooldownActive: this.cooldownUntil ? Date.now() < this.cooldownUntil : false,
      capitalUtilization: this.openPositions.reduce((s, p) => s + p.cost, 0) / this.startingCapital * 100,
      totalTrades: this.tradeLog.length
    };
  }
}

export default RiskManager;
