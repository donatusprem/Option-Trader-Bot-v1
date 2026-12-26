/**
 * Live order safety. The invariant behind every test: the account only ever BUYS options,
 * so net quantity must never go below zero (broker.minNet).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { FakeBroker } from './helpers-fake-broker.js';
import { TradeLifecycleManager, TradeState } from '../src/execution/lifecycle-manager.js';
import { TradeLogger } from '../src/execution/trade-logger.js';
import { RiskManager } from '../src/risk/risk-manager.js';

const SYM = 'NIFTY26D2925300CE';
const rec = (o = {}) => ({
  symbol: `NFO:${SYM}`, optionType: 'CE', strike: 25300, lots: 2, lotSize: 65, quantity: 130,
  premium: 100, entryPrice: 100, totalCost: 13000, orderType: 'MARKET', stopLoss: 80, stopLossIndex: 25200,
  target: 140, trailingStop: 6, trailingActivationPct: 12, breakevenActivationPct: 15, maxPremiumLossPct: 20,
  spot: 25300, vix: 13, instrument_token: 777, ...o,
});

function setup() {
  const broker = new FakeBroker();
  broker.price[SYM] = 100;
  const tradeLogger = new TradeLogger({ dir: mkdtempSync(path.join(os.tmpdir(), 'trades-')) });
  const riskManager = new RiskManager();
  const marketData = { data: { niftySpot: 25300, indiaVIX: 13, optionsQuotes: new Map(), historicalCandles: [] } };
  const events = [];
  const lm = new TradeLifecycleManager({
    kite: broker, marketData, tradeLogger, riskManager, broadcast: (e, d) => events.push([e, d]),
    now: () => new Date(2026, 11, 28, 11, 0),
  });
  lm.useQLearning = false;
  const quote = ltp => { broker.price[SYM] = ltp; marketData.data.optionsQuotes.set(777, { ltp, bidPrice: ltp, askPrice: ltp, lastUpdated: Date.now() }); };
  quote(100);
  const trade = () => tradeLogger.trades[0];
  return { broker, tradeLogger, riskManager, marketData, lm, quote, trade, events };
}
const neverShort = b => assert.ok((b.minNet[SYM] ?? 0) >= 0, `went short: ${b.minNet[SYM]}`);

test('a rejected buy never becomes a position and never produces a sell', async () => {
  const s = setup();
  s.broker.rejectNext = 'Insufficient funds';
  await s.lm.openLive(rec());
  await s.lm._tick();
  s.quote(50);
  await s.lm._tick();
  assert.equal(s.trade().status, 'FAILED');
  assert.equal(s.broker.sells().length, 0);
  assert.equal(s.broker.gtts.length, 0);
  assert.equal(s.riskManager.openPositions.length, 0);
  neverShort(s.broker);
});

test('an unfilled buy is PENDING, has no stop order yet, and is not managed as a position', async () => {
  const s = setup();
  s.broker.autoFill = false;
  await s.lm.openLive(rec());
  s.quote(50);
  await s.lm._tick();
  assert.equal(s.trade().lifecycleState, TradeState.PENDING);
  assert.equal(s.broker.gtts.length, 0);
  assert.equal(s.broker.sells().length, 0);
});

test('levels and the exchange stop are set from the real fill price', async () => {
  const s = setup();
  s.quote(104);
  await s.lm.openLive(rec());
  await s.lm._tick();
  assert.equal(s.trade().entryPrice, 104);
  assert.equal(s.trade().target, 145.6);
  assert.equal(s.broker.activeGTTs().length, 1);
  assert.equal(s.broker.gtts[0].params.orders[0].quantity, 130);
});

test('a buy that stays unfilled is cancelled, and a partial fill is kept at its real size', async () => {
  const s = setup();
  s.broker.autoFill = false;
  await s.lm.openLive(rec());
  s.broker.fill(s.broker.orders[0], 65);
  s.trade().submittedAt = Date.now() - 60000;
  await s.lm._tick();
  await s.lm._tick();
  assert.equal(s.broker.orders[0].status, 'CANCELLED');
  assert.equal(s.trade().lifecycleState, TradeState.OPEN);
  assert.equal(s.trade().quantity, 65);
  assert.equal(s.broker.gtts[0].params.orders[0].quantity, 65);
});

test('a lost response after the buy reached the broker is recovered by its tag', async () => {
  const s = setup();
  s.broker.dropResponseAfterPlacing = true;
  await s.lm.openLive(rec());
  await s.lm._tick();
  assert.equal(s.broker.orders.length, 1);
  assert.equal(s.trade().status, 'OPEN');
  assert.equal(s.trade().orderId, 'O1');
});

test('exit cancels the exchange stop before selling, so it cannot fire later', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.quote(145); await s.lm._tick(); await s.lm._tick();
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.trade().exit.exitPrice, 145);
  assert.equal(s.broker.activeGTTs().length, 0);
  assert.equal(s.broker.net[SYM], 0);
  neverShort(s.broker);
});

test('if the exchange stop cannot be cancelled the bot does not sell on top of it', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.failDeleteGTT = true;
  s.quote(145); await s.lm._tick();
  assert.equal(s.broker.sells().length, 0);
  assert.equal(s.trade().status, 'OPEN');
});

test('when the exchange stop already sold, the bot books that fill and sends no second sell', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.triggerGTT(s.trade().gttId);
  s.quote(70); await s.lm._tick(); await s.lm._tick();
  assert.equal(s.broker.sells().length, 1);
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.trade().exit.exitReason, 'exchange-stop');
  neverShort(s.broker);
});

test('a triggered stop left unfilled by a gap is cancelled and replaced by a market sell', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  const stuck = s.broker.triggerGTT(s.trade().gttId, 0, { fill: false });
  s.quote(60);
  for (let i = 0; i < 3; i++) await s.lm._tick();
  assert.equal(stuck.status, 'CANCELLED');
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.broker.net[SYM], 0);
  neverShort(s.broker);
});

test('never sells more than the account holds (position closed by hand in Kite)', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker._move(SYM, -130);
  s.quote(145); await s.lm._tick(); await s.lm._tick();
  assert.equal(s.broker.sells().length, 0);
  assert.equal(s.trade().status, 'CLOSED');
  neverShort(s.broker);
});

test('does not sell blind when positions cannot be read, and retries', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.failPositions = true;
  s.quote(145); await s.lm._tick();
  assert.equal(s.broker.sells().length, 0);
  s.broker.failPositions = false;
  await s.lm._tick(); await s.lm._tick();
  assert.equal(s.trade().status, 'CLOSED');
});

test('overlapping ticks on a slow connection send one sell', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.latencyMs = 20;
  s.quote(145);
  await Promise.all([s.lm._tick(), s.lm._tick(), s.lm.exitTrade(s.trade(), 'manual-liquidation')]);
  await s.lm._tick();
  assert.equal(s.broker.sells().length, 1);
  neverShort(s.broker);
});

test('a rejected exit is retried instead of being stuck forever', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.rejectNext = 'RMS';
  s.quote(145);
  for (let i = 0; i < 4; i++) await s.lm._tick();
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.broker.net[SYM], 0);
});

test('a lost response after the sell reached the broker does not cause a second sell', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.dropResponseAfterPlacing = true;
  s.quote(145);
  for (let i = 0; i < 3; i++) await s.lm._tick();
  assert.equal(s.broker.sells().length, 1);
  assert.equal(s.trade().status, 'CLOSED');
  neverShort(s.broker);
});

test('a partly filled exit sells only the remainder and books the blended price', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.broker.autoFill = false;
  s.quote(150); await s.lm._tick();
  const first = s.broker.sells()[0];
  s.broker.fill(first, 65, 150);
  s.trade().exitSubmittedAt = Date.now() - 60000;
  await s.lm._tick();            // times out → cancels
  s.broker.autoFill = true;
  s.quote(140);
  for (let i = 0; i < 3; i++) await s.lm._tick();
  assert.equal(s.broker.sells()[1].quantity, 65);
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.trade().exit.exitPrice, 145);
  assert.equal(s.broker.net[SYM], 0);
});

test('a paper trade never reaches the broker, whatever the mode is now', async () => {
  const s = setup();
  process.env.TRADING_MODE = 'live';
  try {
    s.lm.openPaper(rec());
    s.quote(145); await s.lm._tick();
  } finally { delete process.env.TRADING_MODE; }
  assert.equal(s.broker.orders.length, 0);
  assert.equal(s.trade().status, 'CLOSED');
});

test('a live trade is really sold even if the dashboard was switched to paper', async () => {
  const s = setup();
  process.env.TRADING_MODE = 'paper';
  try {
    await s.lm.openLive(rec()); await s.lm._tick();
    s.quote(145); await s.lm._tick(); await s.lm._tick();
  } finally { delete process.env.TRADING_MODE; }
  assert.equal(s.broker.net[SYM], 0);
});

test('trailing stop fires after a winner gives back its gains', async () => {
  const s = setup();
  s.lm.openPaper(rec({ lots: 1, quantity: 65 }));
  s.quote(125); await s.lm._tick();
  s.quote(116); await s.lm._tick();
  assert.equal(s.trade().status, 'CLOSED');
  assert.equal(s.trade().exit.exitReason, 'trailing-stop');
});

test('index stop closes the trade, as it does in the backtest', async () => {
  const s = setup();
  s.lm.openPaper(rec());
  s.marketData.data.niftySpot = 25190;
  s.quote(90); await s.lm._tick();
  assert.equal(s.trade().exit.exitReason, 'structural-stop-loss');
});

test('paper buys at the ask, sells at the bid, and never fills a stop better than the market', async () => {
  const s = setup();
  s.marketData.data.optionsQuotes.set(777, { ltp: 100, bidPrice: 99, askPrice: 101, lastUpdated: Date.now() });
  s.lm.openPaper(rec());
  assert.equal(s.trade().entryPrice, 101);
  s.marketData.data.optionsQuotes.set(777, { ltp: 70, bidPrice: 69, askPrice: 71, lastUpdated: Date.now() });
  await s.lm._tick();
  assert.equal(s.trade().exit.exitPrice, 69);
  assert.ok(s.trade().exit.charges > 0);
  assert.ok(s.trade().exit.pnl < (69 - 101) * 130, 'P&L is after charges');
});

test('partial exit is not booked for live trades (no sell is sent for it)', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  s.quote(118); await s.lm._tick();
  assert.equal(s.trade().quantity, 130);
  assert.equal(s.riskManager.dailyPnL, 0);
});

test('a paper partial exit keeps the rest counted as an open position', async () => {
  const s = setup();
  s.lm.openPaper(rec());
  s.quote(118); await s.lm._tick();
  assert.equal(s.trade().quantity, 65);
  assert.equal(s.riskManager.openPositions.length, 1);
  assert.ok(s.riskManager.dailyPnL > 0);
});

test('open positions and losses survive a restart', async () => {
  const s = setup();
  await s.lm.openLive(rec()); await s.lm._tick();
  const again = new TradeLogger({ dir: s.tradeLogger.dir });
  const rm = new RiskManager();
  rm.restore(again);
  assert.equal(again.getOpenTrades()[0].gttId, s.trade().gttId);
  assert.equal(rm.openPositions.length, 1);
  s.trade().exit = { pnl: -4000 };
  s.tradeLogger.updateTrade(s.trade().id, { status: 'CLOSED' });
  const rm2 = new RiskManager();
  rm2.restore(new TradeLogger({ dir: s.tradeLogger.dir }));
  assert.equal(rm2.dailyPnL, -4000);
  assert.equal(rm2.consecutiveLosses, 1);
});

test("yesterday's open live trade is still managed today", () => {
  const s = setup();
  writeFileSync(path.join(s.tradeLogger.dir, '2020-01-01.json'),
    JSON.stringify([{ id: 'Told', mode: 'live', status: 'OPEN', symbol: `NFO:${SYM}` }, { id: 'Tp', mode: 'paper', status: 'OPEN' }]));
  const next = new TradeLogger({ dir: s.tradeLogger.dir });
  assert.deepEqual(next.getOpenTrades().map(t => t.id), ['Told']);
});
