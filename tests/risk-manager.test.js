/**
 * Phase 0 Unit Tests — RiskManager
 *
 * Covers:
 *   1. IST date used for daily trade count reset (Bug fix #2)
 *   2. In-flight loss proximity check (Bug fix #3)
 *   3. getISTDate() returns correctly formatted IST date
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { RiskManager } from '../src/risk/risk-manager.js';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildRM(overrides = {}) {
  const rm = new RiskManager();
  rm.startingCapital = overrides.startingCapital ?? 100000;
  rm.dailyPnL = overrides.dailyPnL ?? 0;
  rm.dailyTradeCount = overrides.dailyTradeCount ?? 0;
  return rm;
}

// Minimal passing trade (just enough fields to pass all earlier checks)
function makeTrade(overrides = {}) {
  return {
    premium: 100,
    quantity: 25,
    totalCost: 2500,
    inFlightLoss: overrides.inFlightLoss ?? 0,
    ...overrides,
  };
}

// ─── Test 1: IST date helper returns correct format ──────────────────────────

test('getISTDate() returns YYYY-MM-DD formatted IST date', () => {
  const rm = buildRM();
  const date = rm.getISTDate();

  assert.match(date, /^\d{4}-\d{2}-\d{2}$/, 'Should be YYYY-MM-DD format');

  // Parse and verify it is a valid date
  const parsed = new Date(date);
  assert.ok(!isNaN(parsed.getTime()), 'Should be a valid date');
});

// ─── Test 2: Daily trade reset uses IST date, not UTC ────────────────────────

test('daily trade reset uses IST date (Bug fix #2)', () => {
  const rm = buildRM();

  // Manually set lastDailyReset to yesterday in IST
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  rm.lastDailyReset = yesterday.toISOString().split('T')[0];
  rm.dailyTradeCount = 5;  // Should be reset when getISTDate() returns today

  // Force internal IST reset by calling validate (which calls getISTDate())
  // Use a low-cost trade that passes all other checks
  const available = 90000;
  const trade = makeTrade({ totalCost: 2500 });

  const result = rm.validate(trade, available, null, null);

  // Regardless of approval, the daily trade count should have been reset to 0
  // and since we just reset it, the trade should NOT be rejected for daily limit
  assert.ok(
    result.reason !== 'Daily trade limit reached',
    'After IST date reset, daily trade count should be 0 and allow a new trade'
  );
  assert.equal(rm.dailyTradeCount, 0, 'Trade count reset to 0 after IST day boundary');
});

// ─── Test 3: Validate rejects when in-flight losses exceed daily budget ───────

test('validate() rejects trade when in-flight losses would breach daily budget (Bug fix #3)', () => {
  const rm = buildRM({
    startingCapital: 100000,
    dailyPnL: -5000,  // Already lost ₹5k today
  });

  // Daily loss limit is in risk.json (default 5%). 100k * 5% = ₹5000 daily limit.
  // We've already lost ₹5000 (dailyPnL = -5000), so daily circuit breaker fires first.
  // Use a tighter scenario where we're close but not at limit, with in-flight loss.

  const rm2 = buildRM({
    startingCapital: 200000,  // 200k capital
    dailyPnL: -3000,           // Lost 3k so far (1.5% of 200k)
  });
  // Daily loss limit = 200k * 5% = 10k
  // current loss = 3k, in-flight = 6k, new trade risk = 3k
  // 3k + 6k + 3k = 12k > 10k → should reject

  const trade = makeTrade({
    totalCost: 3000,
    premium: 60,
    quantity: 50,
    inFlightLoss: 6000,  // A trailing trade losing ₹6k hasn't settled yet
  });

  const result = rm2.validate(trade, 197000, null, null);

  assert.strictEqual(result.approved, false, 'Should reject when in-flight + current + new > daily limit');
  assert.match(result.reason, /in-flight losses|Daily loss proximity/, 'Reason should mention in-flight losses or daily loss proximity');
});

// ─── Test 4: In-flight loss check passes when budget is safe ─────────────────

test('validate() passes when in-flight losses are within daily budget', () => {
  const rm = buildRM({
    startingCapital: 200000,
    dailyPnL: -1000,  // Only lost 1k so far
  });
  // Daily limit = 200k * 5% = 10k
  // current = 1k, in-flight = 2k, new = 3k → total 6k < 10k → should pass

  const trade = makeTrade({
    totalCost: 3000,
    premium: 60,
    quantity: 50,
    inFlightLoss: 2000,
  });

  const result = rm.validate(trade, 197000, null, null);

  // Should reach the in-flight PASS check without rejecting on that rule
  const inFlightCheck = result.checks?.find(c => c.rule === 'In-Flight Loss Proximity');
  if (inFlightCheck) {
    assert.strictEqual(inFlightCheck.status, 'PASS', 'In-flight check should pass when within budget');
  }
  // Trade may still fail other checks (daily loss circuit etc.) but NOT on in-flight
  assert.ok(
    !result.reason?.includes('in-flight') || result.reason?.includes('PASS'),
    'Should not be rejected due to in-flight losses when budget is fine'
  );
});

// ─── Test 5: Weekly loss limit blocks trade even when daily budget is OK ──────

test('validate() rejects trade when weekly loss limit is breached', () => {
  const rm = buildRM({ startingCapital: 100000 });
  // risk.json: maxWeeklyLossPct = 10% → ₹10,000 weekly limit
  // Simulate 10% weekly loss (= limit exactly)
  rm.weeklyPnL = -10000; // exactly at the weekly limit

  const trade = makeTrade({ totalCost: 2500 });
  const result = rm.validate(trade, 90000, null, null);

  assert.strictEqual(result.approved, false, 'Should reject when weekly loss limit hit');
  assert.match(result.reason, /Weekly loss limit|weekly/i, 'Reason should mention weekly loss');
});

// ─── Test 6: Max concurrent positions blocks a third trade ───────────────────

test('validate() rejects when maxConcurrentPositions is already reached', () => {
  const rm = buildRM({ startingCapital: 100000 });
  // risk.json: maxConcurrentPositions = 1 (default)
  // Add one existing open position
  rm.openPositions = [{ symbol: 'NFO:NIFTY26MAY24200CE', cost: 5000, entryTime: Date.now() }];

  const trade = makeTrade({ totalCost: 2500 });
  const result = rm.validate(trade, 90000, null, null);

  assert.strictEqual(result.approved, false, 'Should reject when position limit reached');
  assert.match(result.reason, /concurrent positions|position/i, 'Reason should mention position limit');

  // Verify the check result is recorded
  const posCheck = result.checks?.find(c => c.rule === 'Position Limit');
  assert.ok(posCheck, 'Position Limit check should be in checks array');
  assert.equal(posCheck.status, 'FAIL');
});

// ─── Test 7: Streak multipliers — 3-loss streak triggers cooldown ─────────────

test('validate() enters cooldown after maxConsecutiveLosses (3)', () => {
  const rm = buildRM({ startingCapital: 100000 });
  // risk.json: maxConsecutiveLosses = 3
  rm.consecutiveLosses = 3; // exactly at limit

  const trade = makeTrade({ totalCost: 2500 });
  const result = rm.validate(trade, 90000, null, null);

  assert.strictEqual(result.approved, false, 'Should reject on 3 consecutive losses');
  assert.match(result.reason, /consecutive losses|cooldown/i, 'Reason should mention streak or cooldown');
  assert.ok(rm.cooldownUntil != null, 'cooldownUntil should be set');
  assert.ok(rm.cooldownUntil > Date.now(), 'cooldown should be in the future');
});

// ─── Test 8: closePosition correctly updates dailyPnL and consecutiveLosses ───

test('closePosition: updates dailyPnL, weeklyPnL, and resets streak on win', () => {
  const rm = buildRM({ startingCapital: 100000 });
  rm.consecutiveLosses = 2;
  rm.openPositions = [{ symbol: 'NFO:NIFTY26MAY24200CE', cost: 5000, entryTime: Date.now() }];

  rm.closePosition('NFO:NIFTY26MAY24200CE', 1500); // profitable close

  assert.equal(rm.dailyPnL, 1500);
  assert.equal(rm.weeklyPnL, 1500);
  assert.equal(rm.consecutiveLosses, 0, 'Winning trade should reset streak');
  assert.equal(rm.openPositions.length, 0, 'Position should be removed');
});

test('closePosition: increments consecutiveLosses on losing trade', () => {
  const rm = buildRM({ startingCapital: 100000 });
  rm.consecutiveLosses = 1;
  rm.openPositions = [{ symbol: 'NFO:NIFTY26MAY24200CE', cost: 5000, entryTime: Date.now() }];

  rm.closePosition('NFO:NIFTY26MAY24200CE', -2000);

  assert.equal(rm.consecutiveLosses, 2, 'Loss should increment streak to 2');
  assert.equal(rm.dailyPnL, -2000);
});
