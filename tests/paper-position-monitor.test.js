import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import PaperPositionMonitor from '../src/execution/paper-position-monitor.js';

// Freeze wall-clock to 10:00 IST so evaluateExit's 15:20 intraday-cutoff rule
// can't fire when this file is run after-hours. The monitor pulls the clock
// via nowIST() internally, so the test has no other way to control it.
const RealDate = Date;
const FROZEN_MS = new RealDate('2026-05-01T04:30:00Z').getTime(); // 10:00 IST

before(() => {
  class FrozenDate extends RealDate {
    constructor(...args) {
      if (args.length === 0) super(FROZEN_MS);
      else super(...args);
    }
    static now() { return FROZEN_MS; }
  }
  globalThis.Date = FrozenDate;
});

after(() => {
  globalThis.Date = RealDate;
});

function makeHarness(ltp) {
  const trade = {
    id: 'T1',
    symbol: 'NFO:TEST',
    premium: 100,
    entryPrice: 100,
    quantity: 65,
    stopLoss: 70,
    target: 140,
    status: 'OPEN',
    optionType: 'CE',
    highWaterMark: 100,
    timestamp: new Date().toISOString(),
  };
  const closed = [];

  const monitor = new PaperPositionMonitor({
    kite: {
      async getQuotes() {
        return { 'NFO:TEST': { last_price: ltp } };
      }
    },
    tradeLogger: {
      getOpenTrades() {
        return trade.status === 'OPEN' ? [trade] : [];
      },
      logExit(id, exitData) {
        trade.status = 'CLOSED';
        trade.exit = {
          exitPrice: exitData.exitPrice,
          exitReason: exitData.reason,
          pnl: (exitData.exitPrice - trade.premium) * trade.quantity
        };
        closed.push(trade);
        return trade;
      },
      updateTrade(id, data) {
        Object.assign(trade, data);
      }
    },
    riskManager: {
      closePosition(symbol, pnl) {
        trade.closedRisk = { symbol, pnl };
      }
    },
    broadcast() {}
  });

  return { monitor, trade, closed };
}

test('paper monitor closes target hits', async () => {
  const { monitor, trade, closed } = makeHarness(145);
  await monitor.checkOpenPositions();

  assert.equal(closed.length, 1);
  // evaluateExit uses 'premium-target' (unified exit rules, not legacy 'paper-target')
  assert.equal(trade.exit.exitReason, 'premium-target');
  // Exit fills at ltp in paper mode (paper monitor passes ltp, not evaluated exit price)
  assert.equal(trade.exit.pnl, (145 - 100) * 65);
});

test('paper monitor closes stop hits', async () => {
  const { monitor, trade, closed } = makeHarness(65);
  await monitor.checkOpenPositions();

  assert.equal(closed.length, 1);
  // evaluateExit triggers 'hard-premium-stop' (rule 0: premium cap at entry × 0.80)
  // not legacy 'paper-stop-loss'
  assert.equal(trade.exit.exitReason, 'hard-premium-stop');
});

test('paper monitor leaves in-range trades open', async () => {
  const { monitor, trade, closed } = makeHarness(110);
  await monitor.checkOpenPositions();

  assert.equal(closed.length, 0);
  assert.equal(trade.status, 'OPEN');
});
