import test from 'node:test';
import assert from 'node:assert/strict';
import PaperPositionMonitor from '../src/execution/paper-position-monitor.js';

function makeHarness(ltp) {
  const trade = {
    id: 'T1',
    symbol: 'NFO:TEST',
    premium: 100,
    quantity: 65,
    stopLoss: 70,
    target: 140,
    status: 'OPEN'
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
  assert.equal(trade.exit.exitReason, 'paper-target');
  assert.equal(trade.exit.pnl, 2925);
});

test('paper monitor closes stop hits', async () => {
  const { monitor, trade, closed } = makeHarness(65);
  await monitor.checkOpenPositions();

  assert.equal(closed.length, 1);
  assert.equal(trade.exit.exitReason, 'paper-stop-loss');
  assert.equal(trade.exit.pnl, -2275);
});

test('paper monitor leaves in-range trades open', async () => {
  const { monitor, trade, closed } = makeHarness(110);
  await monitor.checkOpenPositions();

  assert.equal(closed.length, 0);
  assert.equal(trade.status, 'OPEN');
});
