import test from 'node:test';
import assert from 'node:assert/strict';
import TradingSystem from '../src/index.js'; // must not start the bot on import

test('importing the orchestrator does not start it', () => {
  assert.equal(new TradingSystem().running, false);
});

test('a slow evaluation cannot overlap the next one', async () => {
  const s = new TradingSystem();
  s.running = true;
  let active = 0, most = 0, runs = 0;
  s._evaluate = async () => { runs++; most = Math.max(most, ++active); await new Promise(r => setTimeout(r, 10)); active--; };
  await Promise.all([s._evaluationLoop(), s._evaluationLoop(), s._evaluationLoop()]);
  assert.equal(most, 1); assert.equal(runs, 1);
  await s._evaluationLoop();
  assert.equal(runs, 2);
});

test('live entry is skipped when margins cannot be read', async () => {
  const s = new TradingSystem();
  s.kite.getMargins = async () => { throw new Error('down'); };
  assert.equal(await s._refreshLiveCapital(), false);
});

test('live capital counts money already in open positions, without double counting', async () => {
  const s = new TradingSystem();
  s.kite.getMargins = async () => ({ net: 80000 });
  s.strategy = { setCapital() {} };
  s.riskManager.openPositions = [{ symbol: 'A', cost: 15000 }];
  s.riskManager.dailyPnL = -5000;
  assert.equal(await s._refreshLiveCapital(), true);
  assert.equal(s.riskManager.startingCapital, 100000);
  assert.equal(s.riskManager.getAvailableMargin(), 80000);
});
