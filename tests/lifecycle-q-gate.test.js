/**
 * Phase 4.5 — Lifecycle Manager respects useQLearning gate (#HIGH-1).
 *
 * The live qAgent.act() call sites must be skipped when config.system.useQLearning
 * is false. Without this gate the agent ran on every tick, untrained, with
 * eps=0.05 → ~5% bars randomly EXIT or TIGHTEN.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeLifecycleManager, TradeState } from '../src/execution/lifecycle-manager.js';

function makeStubs({ useQLearningOverride } = {}) {
  // Lifecycle reads `config.system.useQLearning` at construction; we can't
  // mutate the imported JSON cleanly, so we test the field by injecting after
  // construction. The real production gate is the field; the config flag is
  // its source.
  const tradeLogger = {
    getOpenTrades: () => [],
    updateTrade: () => {},
    logExit: () => ({ exit: { pnl: 0 } }),
  };
  const riskManager = { closePosition: () => {} };
  const tradeAnalyzer = { recordTrade: () => {} };
  const marketData = { data: { niftySpot: 25000, indiaVIX: 15, smc: null, historicalCandles: [] } };
  const kite = {};
  const lm = new TradeLifecycleManager({
    kite, marketData, tradeLogger, riskManager, tradeAnalyzer, broadcast: () => {},
  });
  if (typeof useQLearningOverride === 'boolean') lm.useQLearning = useQLearningOverride;
  // Track qAgent.act / learn calls
  let actCalls = 0;
  let learnCalls = 0;
  lm.qAgent = {
    act: () => { actCalls++; return 'HOLD'; },
    learn: () => { learnCalls++; },
  };
  return { lm, getActCalls: () => actCalls, getLearnCalls: () => learnCalls };
}

test('lifecycle constructor reads useQLearning from config (default true)', () => {
  // Default config.system.useQLearning is true (Phase 4.5) after flag flip.
  const { lm } = makeStubs();
  assert.equal(typeof lm.useQLearning, 'boolean');
  assert.equal(lm.useQLearning, true, 'default must be ON after pretrain');
});

test('useQLearning=false: _handleOpen does NOT call qAgent.act', async () => {
  const { lm, getActCalls } = makeStubs({ useQLearningOverride: false });
  const trade = {
    id: 't1', entryPrice: 100, highWaterMark: 100, timestamp: new Date().toISOString(),
    symbol: 'NIFTY', stopLoss: 90, target: 120, totalCost: 100, lifecycleState: TradeState.OPEN,
    optionType: 'CE',
  };
  // Stub the LTP fetch path so _handleOpen runs without network.
  lm._getLtp = () => 105;
  // Stub exit evaluator + breakeven shield to be no-ops.
  lm._evaluateExit = () => null;
  await lm._handleOpen(trade);
  assert.equal(getActCalls(), 0, 'qAgent.act must NOT be called when gated off');
});

test('useQLearning=true: _handleOpen DOES call qAgent.act', async () => {
  const { lm, getActCalls } = makeStubs({ useQLearningOverride: true });
  const trade = {
    id: 't2', entryPrice: 100, highWaterMark: 100, timestamp: new Date().toISOString(),
    symbol: 'NIFTY', stopLoss: 90, target: 120, totalCost: 100, lifecycleState: TradeState.OPEN,
    optionType: 'CE',
  };
  lm._getLtp = () => 105;
  lm._evaluateExit = () => null;
  await lm._handleOpen(trade);
  assert.equal(getActCalls(), 1, 'qAgent.act must be called when enabled');
});

test('useQLearning=false: _finalizeTrade does NOT call qAgent.learn', () => {
  const { lm, getLearnCalls } = makeStubs({ useQLearningOverride: false });
  const trade = { id: 't3', entryPrice: 100, highWaterMark: 110, symbol: 'NIFTY' };
  lm._transition = () => {};
  lm._finalizeTrade(trade, 108);
  assert.equal(getLearnCalls(), 0, 'qAgent.learn must NOT be called when gated off');
});
