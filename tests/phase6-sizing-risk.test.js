/**
 * Phase 6.0 — Position Sizing & Risk fixes (slippage, streak/proximity, profit-lock, recalc)
 *
 * Tests cover:
 *  WS1 — slippage buffer at sizing + recalcLevelsFromFill
 *  WS2 — _riskStateMultipliers (streak + loss proximity)
 *  WS3 — ThetaTracker.update + severity classification
 *  WS4 — applyProfitLockShield (10% lock, 5% trail)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyBreakevenShield,
  applyProfitLockShield,
  recalcLevelsFromFill,
  evaluateExit,
} from '../src/execution/exit-rules.js';
import { ThetaTracker } from '../src/analytics/theta-tracker.js';
import { _riskStateMultipliers } from '../src/strategies/directional.js';

// ─── WS1 — recalcLevelsFromFill ────────────────────────────────────────

test('WS1 recalcLevelsFromFill: scales SL/target preserving % when actualFill > signal', () => {
  const trade = { entryPrice: 100, stopLoss: 60, target: 150, highWaterMark: 100 };
  const ok = recalcLevelsFromFill(trade, 105);
  assert.equal(ok, true);
  assert.equal(trade.entryPrice, 105);
  assert.equal(trade.stopLoss, 63);    // 60 * 1.05
  assert.equal(trade.target, 157.5);   // 150 * 1.05
  assert.equal(trade.signalEntryPrice, 100);
  assert.equal(trade.signalStopLoss, 60);
  assert.equal(trade.signalTarget, 150);
  assert.equal(trade.highWaterMark, 105); // bumped to fill
});

test('WS1 recalcLevelsFromFill: idempotent — re-running with same fill is a no-op', () => {
  const trade = { entryPrice: 100, stopLoss: 60, target: 150, highWaterMark: 100 };
  recalcLevelsFromFill(trade, 105);
  const second = recalcLevelsFromFill(trade, 105);
  assert.equal(second, false);
  assert.equal(trade.stopLoss, 63);
});

test('WS1 recalcLevelsFromFill: drift below 0.01% is treated as no-op', () => {
  const trade = { entryPrice: 100, stopLoss: 60, target: 150 };
  const ok = recalcLevelsFromFill(trade, 100.005); // 0.005% drift
  assert.equal(ok, false);
  assert.equal(trade.stopLoss, 60);
});

test('WS1 recalcLevelsFromFill: handles invalid fills gracefully', () => {
  const trade = { entryPrice: 100, stopLoss: 60, target: 150 };
  assert.equal(recalcLevelsFromFill(trade, 0), false);
  assert.equal(recalcLevelsFromFill(trade, NaN), false);
  assert.equal(recalcLevelsFromFill(null, 105), false);
  assert.equal(recalcLevelsFromFill(trade, -1), false);
});

// ─── WS2 — _riskStateMultipliers ───────────────────────────────────────

test('WS2 riskState multipliers: null state → 1.0/1.0', () => {
  const m = _riskStateMultipliers(null);
  assert.equal(m.streakMultiplier, 1.0);
  assert.equal(m.proximityMultiplier, 1.0);
});

test('WS2 riskState multipliers: streak table progresses correctly', () => {
  const wins = _riskStateMultipliers({ consecutiveLosses: 0, dailyLossPct: 0, maxDailyLossPct: 5 });
  const oneL = _riskStateMultipliers({ consecutiveLosses: 1, dailyLossPct: 0, maxDailyLossPct: 5 });
  const twoL = _riskStateMultipliers({ consecutiveLosses: 2, dailyLossPct: 0, maxDailyLossPct: 5 });
  const threeL = _riskStateMultipliers({ consecutiveLosses: 3, dailyLossPct: 0, maxDailyLossPct: 5 });
  const tenL = _riskStateMultipliers({ consecutiveLosses: 10, dailyLossPct: 0, maxDailyLossPct: 5 });
  assert.equal(wins.streakMultiplier, 1.0);
  assert.equal(oneL.streakMultiplier, 1.0);
  assert.equal(twoL.streakMultiplier, 0.7);
  assert.equal(threeL.streakMultiplier, 0.5);
  assert.equal(tenL.streakMultiplier, 0.3); // saturates at table tail
});

test('WS2 riskState multipliers: proximity halves at 50%, quarters at 80%', () => {
  const safe = _riskStateMultipliers({ consecutiveLosses: 0, dailyLossPct: 1, maxDailyLossPct: 5 }); // 20%
  const half = _riskStateMultipliers({ consecutiveLosses: 0, dailyLossPct: 2.5, maxDailyLossPct: 5 }); // 50%
  const quarter = _riskStateMultipliers({ consecutiveLosses: 0, dailyLossPct: 4, maxDailyLossPct: 5 }); // 80%
  assert.equal(safe.proximityMultiplier, 1.0);
  assert.equal(half.proximityMultiplier, 0.5);
  assert.equal(quarter.proximityMultiplier, 0.25);
});

test('WS2 riskState multipliers: graceful when maxDailyLossPct missing/zero', () => {
  const m = _riskStateMultipliers({ consecutiveLosses: 0, dailyLossPct: 5, maxDailyLossPct: 0 });
  assert.equal(m.proximityMultiplier, 1.0);
});

// ─── WS3 — ThetaTracker ────────────────────────────────────────────────

test('WS3 ThetaTracker: computes drag rate for losing trade', () => {
  const trade = { entryPrice: 100, timestamp: new Date(0).toISOString() };
  const result = ThetaTracker.update(trade, 80, 3600 * 1000); // 1h elapsed, lost 20
  assert.equal(result.thetaPerHour, 20);     // 20/h drag
  assert.equal(result.thetaPctPerHour, 20);  // 20% of entry per hour
  assert.equal(result.hoursElapsed, 1);
  assert.deepEqual(trade.theta, result);
});

test('WS3 ThetaTracker: negative drag for winning trade', () => {
  const trade = { entryPrice: 100, timestamp: new Date(0).toISOString() };
  const result = ThetaTracker.update(trade, 130, 3600 * 1000);
  assert.equal(result.thetaPerHour, -30);
  assert.equal(result.thetaPctPerHour, -30);
});

test('WS3 ThetaTracker: floors hoursElapsed at 1 minute to avoid divide-by-zero', () => {
  const trade = { entryPrice: 100, timestamp: new Date(0).toISOString() };
  const result = ThetaTracker.update(trade, 95, 0); // same instant
  assert.ok(result.hoursElapsed >= 1 / 60);
  assert.ok(Number.isFinite(result.thetaPerHour));
});

test('WS3 ThetaTracker: severity bands', () => {
  assert.equal(ThetaTracker.severity({ thetaPctPerHour: 5 }), 'NEUTRAL');
  assert.equal(ThetaTracker.severity({ thetaPctPerHour: 20 }), 'WARN');
  assert.equal(ThetaTracker.severity({ thetaPctPerHour: 35 }), 'SEVERE');
  assert.equal(ThetaTracker.severity(null), 'NEUTRAL');
});

test('WS3 ThetaTracker: rejects invalid input', () => {
  assert.equal(ThetaTracker.update(null, 100), null);
  assert.equal(ThetaTracker.update({ entryPrice: 0, timestamp: new Date().toISOString() }, 100), null);
  assert.equal(ThetaTracker.update({ entryPrice: 100, timestamp: 'not-a-date' }, 100), null);
});

// ─── WS4 — applyProfitLockShield ───────────────────────────────────────

test('WS4 profit-lock: does NOT fire below 10% peak gain', () => {
  const trade = { entryPrice: 100, highWaterMark: 105 };
  const out = applyProfitLockShield(trade, 105, { lockAtPct: 10, trailPct: 5 });
  assert.equal(out, null);
  assert.ok(!trade.profitLockShieldActive);
});

test('WS4 profit-lock: fires at +10%, locks 5% floor and tightens trail', () => {
  const trade = { entryPrice: 100, highWaterMark: 110, trailingActivationPct: 20, trailingStop: 10 };
  const out = applyProfitLockShield(trade, 110, { lockAtPct: 10, trailPct: 5 });
  assert.equal(out.activated, true);
  assert.equal(out.floor, 105);
  assert.equal(out.trailFromHWM, 5);
  assert.equal(trade.maxPremiumLossPct, -5);          // negative → profit floor via rule 0
  assert.equal(trade.trailingActivationPct, 10);      // tightened
  assert.equal(trade.trailingStop, 5);                // tightened
  assert.equal(trade.profitLockShieldActive, true);
});

test('WS4 profit-lock: idempotent — second call returns null', () => {
  const trade = { entryPrice: 100, highWaterMark: 115 };
  applyProfitLockShield(trade, 115);
  const second = applyProfitLockShield(trade, 120);
  assert.equal(second, null);
});

test('WS4 profit-lock: only tightens trail (never widens)', () => {
  const trade = { entryPrice: 100, highWaterMark: 115, trailingActivationPct: 5, trailingStop: 3 };
  applyProfitLockShield(trade, 115);
  // Was already tighter than 10/5 — should be preserved
  assert.equal(trade.trailingActivationPct, 5);
  assert.equal(trade.trailingStop, 3);
});

test('WS4 profit-lock: floor enforced via evaluateExit rule 0 (hard premium cap)', () => {
  const trade = {
    entryPrice: 100,
    highWaterMark: 112,
    optionType: 'CE',
    stopLossIndex: null,
    target: 200,
    trailingActivationPct: 20,
    trailingStop: 10,
  };
  applyProfitLockShield(trade, 112, { lockAtPct: 10, trailPct: 5 });
  // Trade gives back to 104 (below the 105 locked floor)
  const exit = evaluateExit(trade, { worst: 104, best: 112, currentTime: new Date('2026-05-10T10:00:00') });
  assert.ok(exit, 'should trigger exit');
  assert.equal(exit.reason, 'hard-premium-stop');
  assert.equal(exit.exitPrice, 105); // locked floor
});

test('WS4 profit-lock: coexists with breakeven shield (both active)', () => {
  const trade = {
    entryPrice: 100,
    stopLoss: 60,
    target: 200,
    highWaterMark: 110,
    optionType: 'CE',
    stopLossIndex: null,
  };
  applyBreakevenShield(trade, 110); // sets stopLoss=100.5, maxPremiumLossPct=0
  applyProfitLockShield(trade, 110); // overrides maxPremiumLossPct=-5 (tighter)
  assert.equal(trade.breakevenShieldActive, true);
  assert.equal(trade.profitLockShieldActive, true);
  assert.equal(trade.maxPremiumLossPct, -5); // profit-lock floor wins
});
