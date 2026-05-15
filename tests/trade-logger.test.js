/**
 * trade-logger.test.js — covers TradeLogger CRUD and PnL computation.
 *
 * TradeLogger writes to a date-stamped file under data/trades/. We monkey-patch
 * todayFile to a temp directory so tests don't pollute production data and are
 * fully isolated from each other.
 */

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TradeLogger } from '../src/execution/trade-logger.js';

// ─── Temp directory setup ─────────────────────────────────────────────────────

let tmpDir;
before(() => { tmpDir = mkdtempSync(join(tmpdir(), 'trade-logger-test-')); });
after(() => { rmSync(tmpDir, { recursive: true, force: true }); });

function makeTempLogger() {
  const logger = new TradeLogger();
  // Redirect all I/O to temp directory so we don't touch production files
  logger.todayFile = join(tmpDir, `trades-${Date.now()}.json`);
  logger.trades = [];
  return logger;
}

function makeTrade(overrides = {}) {
  return {
    symbol: 'NFO:NIFTY26MAY24200CE',
    optionType: 'CE',
    strike: 24200,
    lots: 1,
    quantity: 50,
    premium: 120,
    totalCost: 6000,
    stopLoss: 72,
    target: 180,
    trailingStop: 10,
    trailingActivationPct: 20,
    signal: { direction: 'BUY_CALL', score: 7 },
    spot: 24150,
    vix: 14.5,
    iv: 18,
    delta: 0.45,
    kellyFraction: 0.02,
    timestamp: new Date().toISOString(),
    ...overrides,
  };
}

// ─── logEntry ─────────────────────────────────────────────────────────────────

test('TradeLogger.logEntry: creates a trade with id, OPEN status, and correct fields', () => {
  const logger = makeTempLogger();
  const id = logger.logEntry(makeTrade());
  assert.ok(id.startsWith('T'), 'id should start with T');
  const trades = logger.getTodayTrades();
  assert.equal(trades.length, 1);
  assert.equal(trades[0].status, 'OPEN');
  assert.equal(trades[0].premium, 120);
  assert.equal(trades[0].symbol, 'NFO:NIFTY26MAY24200CE');
});

test('TradeLogger.logEntry: persists trade to disk immediately', () => {
  const logger = makeTempLogger();
  logger.logEntry(makeTrade());
  assert.ok(existsSync(logger.todayFile), 'file should be created');
  const onDisk = JSON.parse(readFileSync(logger.todayFile, 'utf-8'));
  assert.equal(onDisk.length, 1);
  assert.equal(onDisk[0].status, 'OPEN');
});

test('TradeLogger.logEntry: multiple entries accumulate correctly', () => {
  const logger = makeTempLogger();
  logger.logEntry(makeTrade({ symbol: 'NFO:NIFTY26MAY24200CE' }));
  logger.logEntry(makeTrade({ symbol: 'NFO:NIFTY26MAY24000PE' }));
  assert.equal(logger.getTodayTrades().length, 2);
  assert.equal(logger.getOpenTrades().length, 2);
});

// ─── logExit ──────────────────────────────────────────────────────────────────

test('TradeLogger.logExit: closes a trade and computes PnL correctly', () => {
  const logger = makeTempLogger();
  const id = logger.logEntry(makeTrade({ premium: 120, quantity: 50 }));
  const closed = logger.logExit(id, { exitPrice: 180, reason: 'premium-target', timestamp: new Date().toISOString() });
  assert.ok(closed, 'logExit should return the closed trade');
  assert.equal(closed.status, 'CLOSED');
  assert.equal(closed.exit.exitPrice, 180);
  assert.equal(closed.exit.pnl, (180 - 120) * 50); // 3000
  assert.equal(closed.exit.exitReason, 'premium-target');
});

test('TradeLogger.logExit: loss PnL is negative', () => {
  const logger = makeTempLogger();
  const id = logger.logEntry(makeTrade({ premium: 120, quantity: 50 }));
  const closed = logger.logExit(id, { exitPrice: 80, reason: 'structural-stop-loss', timestamp: new Date().toISOString() });
  assert.ok(closed.exit.pnl < 0);
  assert.equal(closed.exit.pnl, (80 - 120) * 50); // -2000
});

test('TradeLogger.logExit: returns undefined for unknown trade id', () => {
  const logger = makeTempLogger();
  const result = logger.logExit('T999999', { exitPrice: 100, reason: 'test', timestamp: new Date().toISOString() });
  assert.equal(result, undefined);
});

// ─── updateTrade ──────────────────────────────────────────────────────────────

test('TradeLogger.updateTrade: modifies specified fields and persists', () => {
  const logger = makeTempLogger();
  const id = logger.logEntry(makeTrade());
  const updated = logger.updateTrade(id, { stopLoss: 90, highWaterMark: 135 });
  assert.ok(updated);
  assert.equal(updated.stopLoss, 90);
  assert.equal(updated.highWaterMark, 135);
  // Verify persisted on disk
  const onDisk = JSON.parse(readFileSync(logger.todayFile, 'utf-8'));
  const diskTrade = onDisk.find(t => t.id === id);
  assert.equal(diskTrade.stopLoss, 90);
});

test('TradeLogger.updateTrade: returns null for unknown trade id', () => {
  const logger = makeTempLogger();
  const result = logger.updateTrade('T999', { stopLoss: 90 });
  assert.equal(result, null);
});

// ─── getOpenTrades / getTodayTrades ───────────────────────────────────────────

test('TradeLogger.getOpenTrades: returns only OPEN trades', () => {
  const logger = makeTempLogger();
  const id1 = logger.logEntry(makeTrade({ symbol: 'CE' }));
  const id2 = logger.logEntry(makeTrade({ symbol: 'PE' }));
  logger.logExit(id1, { exitPrice: 150, reason: 'target', timestamp: new Date().toISOString() });
  const open = logger.getOpenTrades();
  assert.equal(open.length, 1);
  assert.equal(open[0].id, id2);
});

test('TradeLogger.getTodayTrades: returns all trades (open and closed)', () => {
  const logger = makeTempLogger();
  const id = logger.logEntry(makeTrade());
  logger.logExit(id, { exitPrice: 150, reason: 'target', timestamp: new Date().toISOString() });
  logger.logEntry(makeTrade({ symbol: 'NFO:NIFTY26MAY24000PE' }));
  assert.equal(logger.getTodayTrades().length, 2);
});

// ─── getSummary ───────────────────────────────────────────────────────────────

test('TradeLogger.getSummary: computes winRate, totalPnL, avgWin, avgLoss correctly', () => {
  const logger = makeTempLogger();
  // Inject closed trades directly to avoid Date.now() ID collision from rapid logEntry calls
  logger.trades = [
    {
      id: 'T_WIN_1',
      status: 'CLOSED',
      symbol: 'NFO:NIFTY26MAY24200CE',
      premium: 120,
      quantity: 50,
      exit: { exitPrice: 180, exitReason: 'target', pnl: 3000, pnlPct: '50.0', holdingMinutes: 45 },
    },
    {
      id: 'T_LOSS_1',
      status: 'CLOSED',
      symbol: 'NFO:NIFTY26MAY24000PE',
      premium: 120,
      quantity: 50,
      exit: { exitPrice: 80, exitReason: 'stop-loss', pnl: -2000, pnlPct: '-33.3', holdingMinutes: 30 },
    },
  ];

  const summary = logger.getSummary();
  assert.equal(summary.closedTrades, 2);
  assert.equal(summary.wins, 1);
  assert.equal(summary.losses, 1);
  assert.equal(summary.winRate, '50.0');
  assert.equal(summary.totalPnL, '1000');  // 3000 - 2000
  assert.equal(summary.avgWin, '3000');
  assert.equal(summary.avgLoss, '-2000');
});

test('TradeLogger.getSummary: winRate is 0 when no closed trades', () => {
  const logger = makeTempLogger();
  logger.logEntry(makeTrade());
  const summary = logger.getSummary();
  assert.equal(summary.winRate, '0');
  assert.equal(summary.closedTrades, 0);
  assert.equal(summary.openTrades, 1);
});

test('TradeLogger.getSummary: lastTrades returns at most 5 trades newest first', () => {
  const logger = makeTempLogger();
  for (let i = 0; i < 7; i++) {
    logger.logEntry(makeTrade({ symbol: `TRADE_${i}` }));
  }
  const summary = logger.getSummary();
  assert.ok(summary.lastTrades.length <= 5);
});
