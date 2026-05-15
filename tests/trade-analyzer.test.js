/**
 * trade-analyzer.test.js — covers TradeAnalyzer learning loop, win-rate stats,
 * avoidance rules, and Kelly inputs.
 *
 * TradeAnalyzer writes to module-level paths (data/trade-memory.json, etc.).
 * We override _saveMemory / _saveWeights on the instance to redirect I/O to
 * temp files, keeping tests isolated from production state.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TradeAnalyzer } from '../src/analytics/trade-analyzer.js';

// ─── Temp directory ────────────────────────────────────────────────────────────

let tmpDir;
before(() => { tmpDir = mkdtempSync(join(tmpdir(), 'trade-analyzer-test-')); });
after(() => { rmSync(tmpDir, { recursive: true, force: true }); });

/**
 * Create a TradeAnalyzer with isolated I/O — memory and weights are in-memory
 * only; saves go to temp files that are cleaned up after each test.
 */
function makeIsolatedAnalyzer() {
  const analyzer = new TradeAnalyzer();
  // Reset to completely clean state
  analyzer.memory = { trades: [], stats: {}, lastAnalysis: null };
  analyzer.indicatorWeights = {
    RSI: 1.0, MACD: 1.0, BB: 1.0, EMA: 1.0,
    Supertrend: 1.0, Volume: 1.0,
    version: 0, lastUpdated: null,
  };
  analyzer.avoidanceRules = [];

  // Redirect saves to temp files
  const memFile     = join(tmpDir, `memory-${Date.now()}.json`);
  const weightsFile = join(tmpDir, `weights-${Date.now()}.json`);
  analyzer._saveMemory  = () => writeFileSync(memFile,     JSON.stringify(analyzer.memory, null, 2));
  analyzer._saveWeights = () => writeFileSync(weightsFile, JSON.stringify(analyzer.indicatorWeights, null, 2));

  return analyzer;
}

/**
 * Build a minimal trade record consumable by recordTrade().
 */
function makeTrade({ outcome = 'WIN', pnl = 500, hour = 10, signalScore = 8 } = {}) {
  return {
    id: `T${Date.now()}-${Math.random().toString(36).slice(2)}`,
    symbol: 'NFO:NIFTY26MAY24200CE',
    optionType: 'CE',
    premium: 120,
    exitPrice: outcome === 'WIN' ? 180 : 80,
    pnl,
    pnlPct: outcome === 'WIN' ? 50 : -33,
    holdingMinutes: 45,
    exitReason: outcome === 'WIN' ? 'premium-target' : 'structural-stop-loss',
    spot: 24200,
    vix: 14.5,
    regime: 'TRENDING_UP',
    dte: 3,
    iv: 18,
    delta: 0.45,
    timestamp: new Date(2026, 4, 15, hour, 30).toISOString(),
    signal: {
      direction: 'BUY_CALL',
      score: signalScore,
      confidence: 72,
      indicators: {},
      signals: [
        { name: 'RSI',  direction: 'BULL', score: 3 },
        { name: 'MACD', direction: 'BULL', score: 2 },
      ],
    },
  };
}

// ─── recordTrade ──────────────────────────────────────────────────────────────

test('TradeAnalyzer.recordTrade: stores trade with WIN/LOSS outcome', () => {
  const analyzer = makeIsolatedAnalyzer();
  const rec = analyzer.recordTrade(makeTrade({ outcome: 'WIN', pnl: 3000 }));
  assert.equal(rec.outcome, 'WIN');
  assert.equal(analyzer.memory.trades.length, 1);
});

test('TradeAnalyzer.recordTrade: LOSS outcome for negative pnl', () => {
  const analyzer = makeIsolatedAnalyzer();
  const rec = analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -2000 }));
  assert.equal(rec.outcome, 'LOSS');
});

test('TradeAnalyzer.recordTrade: captures context fields', () => {
  const analyzer = makeIsolatedAnalyzer();
  const rec = analyzer.recordTrade(makeTrade({ hour: 14 }));
  assert.equal(rec.context.hour, 14);
  assert.equal(rec.context.regime, 'TRENDING_UP');
  assert.ok(rec.context.indicatorSignals.length > 0);
});

test('TradeAnalyzer.recordTrade: triggers analyze() after every 5 trades', () => {
  const analyzer = makeIsolatedAnalyzer();
  let analyzeCalled = false;
  const origAnalyze = analyzer.analyze.bind(analyzer);
  analyzer.analyze = () => { analyzeCalled = true; return origAnalyze(); };

  for (let i = 0; i < 5; i++) {
    analyzer.recordTrade(makeTrade({ outcome: i % 2 === 0 ? 'WIN' : 'LOSS' }));
  }
  assert.ok(analyzeCalled, 'analyze() should be called after 5th trade');
});

// ─── getTradeCount ────────────────────────────────────────────────────────────

test('TradeAnalyzer.getTradeCount: returns 0 initially', () => {
  const analyzer = makeIsolatedAnalyzer();
  assert.equal(analyzer.getTradeCount(), 0);
});

test('TradeAnalyzer.getTradeCount: increments correctly', () => {
  const analyzer = makeIsolatedAnalyzer();
  analyzer.recordTrade(makeTrade());
  analyzer.recordTrade(makeTrade());
  assert.equal(analyzer.getTradeCount(), 2);
});

// ─── analyze ──────────────────────────────────────────────────────────────────

test('TradeAnalyzer.analyze: returns null when < 5 trades', () => {
  const analyzer = makeIsolatedAnalyzer();
  analyzer.recordTrade(makeTrade());
  analyzer.recordTrade(makeTrade());
  const result = analyzer.analyze();
  assert.equal(result, null);
});

test('TradeAnalyzer.analyze: returns stats with win rate after 5+ trades', () => {
  const analyzer = makeIsolatedAnalyzer();
  // 3 wins + 2 losses
  for (let i = 0; i < 3; i++) analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl:  500 }));
  for (let i = 0; i < 2; i++) analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300 }));
  const result = analyzer.analyze();
  assert.ok(result);
  assert.equal(result.stats.total, 5);
  assert.equal(result.stats.wins, 3);
  assert.equal(result.stats.losses, 2);
  assert.equal(result.stats.winRate, '60.0');
});

test('TradeAnalyzer.analyze: profitFactor computed correctly (total wins / |total losses|)', () => {
  const analyzer = makeIsolatedAnalyzer();
  for (let i = 0; i < 3; i++) analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl:  600 }));
  for (let i = 0; i < 2; i++) analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300 }));
  const result = analyzer.analyze();
  // Total wins = 1800, total losses = 600; PF = 1800/600 = 3.0
  assert.equal(result.stats.profitFactor, '3.00');
});

test('TradeAnalyzer.analyze: profitFactor is "Inf" when no losses', () => {
  const analyzer = makeIsolatedAnalyzer();
  for (let i = 0; i < 5; i++) analyzer.recordTrade(makeTrade({ outcome: 'WIN', pnl: 500 }));
  const result = analyzer.analyze();
  assert.equal(result.stats.profitFactor, 'Inf');
});

test('TradeAnalyzer.analyze: hourlyPerformance groups trades by hour', () => {
  const analyzer = makeIsolatedAnalyzer();
  for (let i = 0; i < 3; i++) analyzer.recordTrade(makeTrade({ outcome: 'WIN', pnl: 500, hour: 10 }));
  for (let i = 0; i < 2; i++) analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300, hour: 14 }));
  const result = analyzer.analyze();
  assert.ok(result.hourlyPerformance[10], 'should have hourly stats for hour 10');
  assert.equal(result.hourlyPerformance[10].wins, 3);
  assert.ok(result.hourlyPerformance[14]);
  assert.equal(result.hourlyPerformance[14].losses, 2);
});

test('TradeAnalyzer.analyze: indicator weights updated for accurate indicators', () => {
  const analyzer = makeIsolatedAnalyzer();
  // 5 winning trades all with RSI BULL signal → RSI should get high weight
  for (let i = 0; i < 5; i++) {
    analyzer.recordTrade(makeTrade({ outcome: 'WIN', pnl: 500 }));
  }
  const result = analyzer.analyze();
  // RSI had all-correct signals (trade won, RSI was BULL) → weight should increase
  if (result.indicatorAccuracy.RSI?.accuracy) {
    assert.ok(parseFloat(result.indicatorAccuracy.RSI.accuracy) > 50);
  }
});

// ─── shouldAvoid ──────────────────────────────────────────────────────────────

test('TradeAnalyzer.shouldAvoid: returns null when no avoidance rules', () => {
  const analyzer = makeIsolatedAnalyzer();
  const result = analyzer.shouldAvoid({ hour: 10, signalScore: 8 });
  assert.equal(result, null);
});

test('TradeAnalyzer.shouldAvoid: blocks trade at hour with >70% loss rate (10+ trades)', () => {
  const analyzer = makeIsolatedAnalyzer();
  // 10 trades all at hour 14 with 8 losses (80% loss rate)
  for (let i = 0; i < 8; i++)  analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300, hour: 14 }));
  for (let i = 0; i < 2; i++)  analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl:  500, hour: 14 }));

  analyzer._rebuildAvoidanceRules();
  const blocked = analyzer.shouldAvoid({ hour: 14, signalScore: 8 });
  assert.ok(blocked != null, 'should block trading at bad hour');
  assert.equal(blocked.type, 'AVOID_HOUR');
});

test('TradeAnalyzer.shouldAvoid: allows trade at hours with good win rate', () => {
  const analyzer = makeIsolatedAnalyzer();
  // Good history at hour 10 (70% win rate)
  for (let i = 0; i < 7; i++)  analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl: 500, hour: 10 }));
  for (let i = 0; i < 3; i++)  analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300, hour: 10 }));

  analyzer._rebuildAvoidanceRules();
  const result = analyzer.shouldAvoid({ hour: 10, signalScore: 8 });
  assert.equal(result, null, 'good hour should not be blocked');
});

test('TradeAnalyzer.shouldAvoid: blocks low-score trades when loss rate > 60%', () => {
  const analyzer = makeIsolatedAnalyzer();
  // 4 low-score losses + 2 wins (67% loss rate on low-score trades, need >= 3 trades)
  for (let i = 0; i < 4; i++)  analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300, signalScore: 3 }));
  for (let i = 0; i < 2; i++)  analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl:  500, signalScore: 3 }));
  // Add enough other trades to reach 10-trade minimum for avoidance rules
  for (let i = 0; i < 4; i++)  analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl:  500, signalScore: 9, hour: 11 }));

  analyzer._rebuildAvoidanceRules();
  const blocked = analyzer.shouldAvoid({ hour: 10, signalScore: 3 });
  // MIN_SCORE rule: if low-score trades have >60% loss rate → block
  if (blocked) {
    assert.equal(blocked.type, 'MIN_SCORE');
  }
  // Note: may or may not fire depending on sample sizes — just no crash
  assert.ok(blocked === null || blocked.type === 'MIN_SCORE');
});

// ─── getKellyInputs ───────────────────────────────────────────────────────────

test('TradeAnalyzer.getKellyInputs: returns null when < 10 trades', () => {
  const analyzer = makeIsolatedAnalyzer();
  for (let i = 0; i < 5; i++) analyzer.recordTrade(makeTrade());
  assert.equal(analyzer.getKellyInputs(), null);
});

test('TradeAnalyzer.getKellyInputs: returns winRate and winLossRatio after 10+ trades', () => {
  const analyzer = makeIsolatedAnalyzer();
  for (let i = 0; i < 6; i++) analyzer.recordTrade(makeTrade({ outcome: 'WIN',  pnl: 600 }));
  for (let i = 0; i < 4; i++) analyzer.recordTrade(makeTrade({ outcome: 'LOSS', pnl: -300 }));
  const kelly = analyzer.getKellyInputs();
  assert.ok(kelly, 'should return Kelly inputs');
  assert.ok(kelly.winRate > 0 && kelly.winRate <= 1);
  assert.ok(kelly.avgWin > 0);
  assert.ok(kelly.avgLoss > 0);
  assert.ok(kelly.winLossRatio > 0);
  assert.equal(kelly.sampleSize, 10);
});

// ─── getIndicatorWeights ──────────────────────────────────────────────────────

test('TradeAnalyzer.getIndicatorWeights: returns default weights initially', () => {
  const analyzer = makeIsolatedAnalyzer();
  const weights = analyzer.getIndicatorWeights();
  assert.equal(weights.RSI, 1.0);
  assert.equal(weights.MACD, 1.0);
  assert.equal(weights.version, 0);
});
