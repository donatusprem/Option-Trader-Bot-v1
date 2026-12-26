import test from 'node:test';
import assert from 'node:assert/strict';
import { RiskManager } from '../src/risk/risk-manager.js';

const trade = (symbol = 'NFO:A') => ({ symbol, premium: 10, quantity: 65, totalCost: 650 });

test('the open-position limit is enforced', () => {
  const rm = new RiskManager();
  rm.maxConcurrentPositions = 2;
  rm.addPosition(trade('NFO:A')); rm.addPosition(trade('NFO:B'));
  const r = rm.validate(trade('NFO:C'), 90000);
  assert.equal(r.approved, false);
  assert.match(r.reason, /concurrent positions/);
});

test('regime adaptations can lower the position limit but not raise it', () => {
  const rm = new RiskManager();
  rm.maxConcurrentPositions = 1;
  rm.addPosition(trade('NFO:A'));
  assert.equal(rm.validate(trade('NFO:B'), 90000, null, { maxConcurrentPositions: 9 }).approved, false);
});

test('a second position in the same contract is refused', () => {
  const rm = new RiskManager();
  rm.addPosition(trade('NFO:A'));
  assert.match(rm.validate(trade('NFO:A'), 90000).reason, /already open/i);
});

test('monthly loss limit halts trading', () => {
  const rm = new RiskManager();
  rm.startingCapital = 100000; rm.monthlyPnL = -15000;
  assert.match(rm.validate(trade(), 90000).reason, /Monthly loss/);
});

test('a daily-loss halt lifts on the next IST day, a weekly one does not', () => {
  const rm = new RiskManager();
  rm.startingCapital = 100000; rm.dailyPnL = -6000;
  assert.equal(rm.validate(trade(), 90000).approved, false);
  rm.lastDailyReset = '2020-01-01';
  assert.equal(rm.validate(trade(), 90000).approved, true);
  rm.weeklyPnL = -11000;
  assert.equal(rm.validate(trade(), 90000).approved, false);
  rm.lastDailyReset = '2020-01-01';
  assert.equal(rm.validate(trade(), 90000).approved, false);
});
