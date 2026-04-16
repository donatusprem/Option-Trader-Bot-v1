/**
 * Trade Analyzer — the learning memory of the bot.
 *
 * After every trade:
 *   1. Stores full context (indicators, VIX, regime, Greeks, time-of-day)
 *   2. Identifies patterns in wins vs losses
 *   3. Generates avoidance rules from losing patterns
 *   4. Recalibrates indicator weights based on predictive accuracy
 *   5. Feeds updated stats to Kelly Criterion
 *
 * This is the "self-improvement" core.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from '../utils/logger.js';
import { mean, stddev, percentile } from '../utils/math.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const log = createLogger('TradeAnalyzer');
const MEMORY_FILE = path.resolve(__dirname, '../../data/trade-memory.json');
const WEIGHTS_FILE = path.resolve(__dirname, '../../data/indicator-weights.json');

export class TradeAnalyzer {
  constructor() {
    this.memory = this._loadMemory();
    this.indicatorWeights = this._loadWeights();
    this.avoidanceRules = [];
    this._rebuildAvoidanceRules();
  }

  // ─── Memory Persistence ──────────────────────────────────────────────────

  _loadMemory() {
    try {
      if (existsSync(MEMORY_FILE)) {
        return JSON.parse(readFileSync(MEMORY_FILE, 'utf-8'));
      }
    } catch (e) { log.warn('Could not load trade memory'); }
    return { trades: [], stats: {}, lastAnalysis: null };
  }

  _saveMemory() {
    const dir = path.dirname(MEMORY_FILE);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileSync(MEMORY_FILE, JSON.stringify(this.memory, null, 2));
  }

  _loadWeights() {
    try {
      if (existsSync(WEIGHTS_FILE)) {
        return JSON.parse(readFileSync(WEIGHTS_FILE, 'utf-8'));
      }
    } catch (e) { log.warn('Could not load indicator weights'); }
    // Default equal weights
    return {
      RSI: 1.0, MACD: 1.0, BB: 1.0, EMA: 1.0,
      Supertrend: 1.0, Volume: 1.0,
      version: 0,
      lastUpdated: null
    };
  }

  _saveWeights() {
    writeFileSync(WEIGHTS_FILE, JSON.stringify(this.indicatorWeights, null, 2));
  }

  // ─── Record Trade ────────────────────────────────────────────────────────

  /**
   * Store a completed trade with full context for learning.
   * Call this after every trade closes.
   */
  recordTrade(tradeData) {
    const record = {
      id: tradeData.id || `T${Date.now()}`,
      timestamp: tradeData.timestamp || new Date().toISOString(),
      symbol: tradeData.symbol,
      optionType: tradeData.optionType,
      direction: tradeData.signal?.direction,
      entryPrice: tradeData.premium,
      exitPrice: tradeData.exitPrice,
      pnl: tradeData.pnl,
      pnlPct: tradeData.pnlPct,
      holdingMinutes: tradeData.holdingMinutes,
      exitReason: tradeData.exitReason,

      // Context at entry
      context: {
        spot: tradeData.spot,
        vix: tradeData.vix,
        regime: tradeData.regime,
        dte: tradeData.dte,
        iv: tradeData.iv,
        delta: tradeData.delta,
        signalScore: tradeData.signal?.score,
        signalConfidence: tradeData.signal?.confidence,
        hour: new Date(tradeData.timestamp).getHours(),
        dayOfWeek: new Date(tradeData.timestamp).getDay(),

        // Individual indicator states at entry
        indicators: tradeData.signal?.indicators || {},

        // Which indicators were bullish/bearish
        indicatorSignals: tradeData.signal?.signals?.map(s => ({
          name: s.name,
          direction: s.direction,
          score: s.score
        })) || []
      },

      // Outcome
      outcome: tradeData.pnl > 0 ? 'WIN' : 'LOSS'
    };

    this.memory.trades.push(record);
    this._saveMemory();

    log.info(`📊 Trade recorded for learning: ${record.outcome} | PnL: ₹${record.pnl?.toFixed(0)}`);

    // Trigger analysis after every 5 trades
    if (this.memory.trades.length % 5 === 0) {
      this.analyze();
    }

    return record;
  }

  // ─── Analysis Engine ─────────────────────────────────────────────────────

  /**
   * Full analysis pass — discovers patterns, updates weights, generates rules.
   * Call periodically or after N trades.
   */
  analyze() {
    const trades = this.memory.trades;
    if (trades.length < 5) {
      log.info('Need at least 5 trades for meaningful analysis');
      return null;
    }

    log.info(`Analyzing ${trades.length} trades for self-improvement...`);

    const wins = trades.filter(t => t.outcome === 'WIN');
    const losses = trades.filter(t => t.outcome === 'LOSS');

    // ─── 1. Basic Performance Stats ──────────────────────────────────
    const stats = {
      total: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRate: (wins.length / trades.length * 100).toFixed(1),
      avgWinPnl: wins.length ? mean(wins.map(t => t.pnl || 0)).toFixed(0) : 0,
      avgLossPnl: losses.length ? mean(losses.map(t => t.pnl || 0)).toFixed(0) : 0,
      profitFactor: losses.length
        ? Math.abs(wins.reduce((s, t) => s + (t.pnl || 0), 0) / losses.reduce((s, t) => s + (t.pnl || 0), 0)).toFixed(2)
        : 'Inf',
      totalPnl: trades.reduce((s, t) => s + (t.pnl || 0), 0).toFixed(0),
      bestTrade: Math.max(...trades.map(t => t.pnl || 0)).toFixed(0),
      worstTrade: Math.min(...trades.map(t => t.pnl || 0)).toFixed(0),
    };

    // ─── 2. Indicator Accuracy — which indicators predicted correctly ─
    const indicatorAccuracy = {};
    for (const trade of trades) {
      const wasCorrectDirection = trade.outcome === 'WIN';
      for (const sig of (trade.context?.indicatorSignals || [])) {
        if (!indicatorAccuracy[sig.name]) {
          indicatorAccuracy[sig.name] = { correct: 0, incorrect: 0, neutral: 0, total: 0 };
        }
        indicatorAccuracy[sig.name].total++;

        if (sig.direction === 'NEUTRAL') {
          indicatorAccuracy[sig.name].neutral++;
        } else if (wasCorrectDirection) {
          indicatorAccuracy[sig.name].correct++;
        } else {
          indicatorAccuracy[sig.name].incorrect++;
        }
      }
    }

    // Calculate accuracy and update weights
    for (const [name, acc] of Object.entries(indicatorAccuracy)) {
      const activeSignals = acc.total - acc.neutral;
      if (activeSignals >= 3) { // need enough samples
        acc.accuracy = (acc.correct / activeSignals * 100).toFixed(1);
        // Weight = accuracy/50 (so 50% accuracy = 1.0x, 70% = 1.4x, 30% = 0.6x)
        const newWeight = Math.max(0.3, Math.min(2.0, acc.correct / activeSignals * 2));
        this.indicatorWeights[name] = +newWeight.toFixed(2);
      }
    }

    this.indicatorWeights.version++;
    this.indicatorWeights.lastUpdated = new Date().toISOString();
    this._saveWeights();

    // ─── 3. Pattern Discovery ────────────────────────────────────────
    const patterns = this._discoverPatterns(wins, losses);

    // ─── 4. Time-of-Day Analysis ─────────────────────────────────────
    const hourlyPerf = {};
    for (const t of trades) {
      const h = t.context?.hour;
      if (h === undefined) continue;
      if (!hourlyPerf[h]) hourlyPerf[h] = { wins: 0, losses: 0, pnl: 0 };
      if (t.outcome === 'WIN') hourlyPerf[h].wins++;
      else hourlyPerf[h].losses++;
      hourlyPerf[h].pnl += (t.pnl || 0);
    }

    // ─── 5. VIX Zone Analysis ────────────────────────────────────────
    const vixZones = { low: { wins: 0, losses: 0 }, medium: { wins: 0, losses: 0 }, high: { wins: 0, losses: 0 } };
    for (const t of trades) {
      const v = t.context?.vix;
      if (!v) continue;
      const zone = v < 15 ? 'low' : v < 22 ? 'medium' : 'high';
      if (t.outcome === 'WIN') vixZones[zone].wins++;
      else vixZones[zone].losses++;
    }

    // ─── 6. Regime Performance ───────────────────────────────────────
    const regimePerf = {};
    for (const t of trades) {
      const r = t.context?.regime || 'UNKNOWN';
      if (!regimePerf[r]) regimePerf[r] = { wins: 0, losses: 0, pnl: 0 };
      if (t.outcome === 'WIN') regimePerf[r].wins++;
      else regimePerf[r].losses++;
      regimePerf[r].pnl += (t.pnl || 0);
    }

    // ─── 7. Generate Avoidance Rules ─────────────────────────────────
    this._rebuildAvoidanceRules();

    // Compile analysis
    const analysis = {
      timestamp: new Date().toISOString(),
      stats,
      indicatorAccuracy,
      indicatorWeights: { ...this.indicatorWeights },
      patterns,
      hourlyPerformance: hourlyPerf,
      vixZonePerformance: vixZones,
      regimePerformance: regimePerf,
      avoidanceRules: this.avoidanceRules,
      recommendations: this._generateRecommendations(stats, indicatorAccuracy, hourlyPerf, vixZones)
    };

    this.memory.stats = stats;
    this.memory.lastAnalysis = analysis;
    this._saveMemory();

    log.info(`Analysis complete. Win rate: ${stats.winRate}%, Profit factor: ${stats.profitFactor}`);
    log.info(`Indicator weights updated (v${this.indicatorWeights.version}):`,
      Object.entries(this.indicatorWeights)
        .filter(([k]) => !['version', 'lastUpdated'].includes(k))
        .map(([k, v]) => `${k}=${v}`)
        .join(', ')
    );

    return analysis;
  }

  // ─── Pattern Discovery ───────────────────────────────────────────────────

  _discoverPatterns(wins, losses) {
    const patterns = [];

    // Pattern: Signal score threshold
    if (wins.length >= 3 && losses.length >= 3) {
      const avgWinScore = mean(wins.map(t => Math.abs(t.context?.signalScore || 0)));
      const avgLossScore = mean(losses.map(t => Math.abs(t.context?.signalScore || 0)));

      if (avgWinScore > avgLossScore + 1) {
        patterns.push({
          type: 'SIGNAL_SCORE',
          finding: `Winning trades had avg score ${avgWinScore.toFixed(1)} vs losing trades ${avgLossScore.toFixed(1)}`,
          recommendation: `Raise signal threshold to ${Math.ceil(avgLossScore + 1)}`
        });
      }
    }

    // Pattern: IV at entry
    const winsWithIV = wins.filter(t => t.context?.iv);
    const lossesWithIV = losses.filter(t => t.context?.iv);
    if (winsWithIV.length >= 3 && lossesWithIV.length >= 3) {
      const avgWinIV = mean(winsWithIV.map(t => parseFloat(t.context.iv)));
      const avgLossIV = mean(lossesWithIV.map(t => parseFloat(t.context.iv)));

      if (avgLossIV > avgWinIV * 1.2) {
        patterns.push({
          type: 'IV_TOO_HIGH',
          finding: `Losses occurred at higher IV (${avgLossIV.toFixed(1)}%) vs wins (${avgWinIV.toFixed(1)}%)`,
          recommendation: `Avoid entries when IV > ${(avgWinIV * 1.1).toFixed(0)}%`
        });
      }
    }

    // Pattern: Holding time
    const winsWithTime = wins.filter(t => t.holdingMinutes);
    const lossesWithTime = losses.filter(t => t.holdingMinutes);
    if (winsWithTime.length >= 3) {
      const optimalHolding = mean(winsWithTime.map(t => t.holdingMinutes));
      patterns.push({
        type: 'OPTIMAL_HOLDING',
        finding: `Average winning trade held for ${optimalHolding.toFixed(0)} minutes`,
        recommendation: `Consider time-based exit around ${Math.round(optimalHolding)} minutes`
      });
    }

    return patterns;
  }

  // ─── Avoidance Rules ─────────────────────────────────────────────────────

  _rebuildAvoidanceRules() {
    this.avoidanceRules = [];
    const trades = this.memory.trades;
    if (trades.length < 10) return;

    const losses = trades.filter(t => t.outcome === 'LOSS');
    if (losses.length < 3) return;

    // Rule: Avoid specific hours with >70% loss rate
    const hourStats = {};
    for (const t of trades) {
      const h = t.context?.hour;
      if (h === undefined) continue;
      if (!hourStats[h]) hourStats[h] = { wins: 0, losses: 0 };
      if (t.outcome === 'WIN') hourStats[h].wins++;
      else hourStats[h].losses++;
    }

    for (const [hour, s] of Object.entries(hourStats)) {
      const total = s.wins + s.losses;
      if (total >= 3 && s.losses / total > 0.7) {
        this.avoidanceRules.push({
          type: 'AVOID_HOUR',
          condition: `hour === ${hour}`,
          reason: `${(s.losses / total * 100).toFixed(0)}% loss rate at ${hour}:00 (${total} trades)`,
          severity: 'HIGH'
        });
      }
    }

    // Rule: Avoid low-score trades
    const lowScoreTrades = trades.filter(t => Math.abs(t.context?.signalScore || 0) < 5);
    if (lowScoreTrades.length >= 3) {
      const lowScoreLossRate = lowScoreTrades.filter(t => t.outcome === 'LOSS').length / lowScoreTrades.length;
      if (lowScoreLossRate > 0.6) {
        this.avoidanceRules.push({
          type: 'MIN_SCORE',
          condition: 'absScore < 5',
          reason: `${(lowScoreLossRate * 100).toFixed(0)}% loss rate on low-score (<5) trades`,
          severity: 'HIGH'
        });
      }
    }
  }

  // ─── Recommendations ─────────────────────────────────────────────────────

  _generateRecommendations(stats, accuracy, hourly, vix) {
    const recs = [];

    // Win rate recommendation
    const wr = parseFloat(stats.winRate);
    if (wr < 40) {
      recs.push({ priority: 'HIGH', text: `Win rate is ${stats.winRate}% — raise signal threshold or reduce trades` });
    } else if (wr > 60) {
      recs.push({ priority: 'LOW', text: `Win rate is ${stats.winRate}% — system performing well, consider slightly more aggressive sizing` });
    }

    // Profit factor
    const pf = parseFloat(stats.profitFactor);
    if (pf < 1) {
      recs.push({ priority: 'CRITICAL', text: `Profit factor ${stats.profitFactor} — system is net losing. Review losing patterns.` });
    }

    // Weak indicators
    for (const [name, acc] of Object.entries(accuracy)) {
      if (acc.accuracy && parseFloat(acc.accuracy) < 40) {
        recs.push({ priority: 'MEDIUM', text: `${name} indicator is ${acc.accuracy}% accurate — weight reduced. Consider disabling if persists.` });
      }
    }

    return recs;
  }

  // ─── Public API ──────────────────────────────────────────────────────────

  /**
   * Check if a proposed trade should be avoided based on learned rules.
   * @param {object} tradeContext - { hour, signalScore, vix, regime }
   * @returns {object|null} avoidance rule that blocks, or null if OK
   */
  shouldAvoid(tradeContext) {
    for (const rule of this.avoidanceRules) {
      if (rule.type === 'AVOID_HOUR' && tradeContext.hour === parseInt(rule.condition.split('=== ')[1])) {
        return rule;
      }
      if (rule.type === 'MIN_SCORE' && Math.abs(tradeContext.signalScore || 0) < 5) {
        return rule;
      }
    }
    return null;
  }

  /** Get current indicator weights for the signal generator */
  getIndicatorWeights() {
    return this.indicatorWeights;
  }

  /** Get Kelly inputs from trade history */
  getKellyInputs() {
    const trades = this.memory.trades;
    if (trades.length < 10) return null;

    const recent = trades.slice(-30);
    const wins = recent.filter(t => t.outcome === 'WIN');
    const losses = recent.filter(t => t.outcome === 'LOSS');

    if (wins.length === 0 || losses.length === 0) return null;

    return {
      winRate: wins.length / recent.length,
      avgWin: mean(wins.map(t => Math.abs(t.pnlPct || t.pnl || 0))),
      avgLoss: mean(losses.map(t => Math.abs(t.pnlPct || t.pnl || 0))),
      winLossRatio: mean(wins.map(t => Math.abs(t.pnl || 0))) / mean(losses.map(t => Math.abs(t.pnl || 0))),
      sampleSize: recent.length
    };
  }

  /** Get full analysis for dashboard */
  getAnalysis() {
    return this.memory.lastAnalysis;
  }

  /** Get trade count */
  getTradeCount() {
    return this.memory.trades.length;
  }
}

export default TradeAnalyzer;
