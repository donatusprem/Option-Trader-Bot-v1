/**
 * exit-rules.test.js — comprehensive coverage for evaluateExit() and shields.
 *
 * phase6-sizing-risk.test.js already covers:
 *   recalcLevelsFromFill, applyProfitLockShield, and partial applyBreakevenShield.
 *
 * This file covers the six evaluateExit() rules plus remaining shield scenarios.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateExit,
  applyBreakevenShield,
} from '../src/execution/exit-rules.js';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeTime(h, m) {
  const d = new Date('2026-05-10T00:00:00Z');
  d.setHours(h, m, 0, 0);
  return d;
}

/**
 * A base trade that passes all rules (no exit triggered) for a given snapshot.
 * Tests override individual fields to trigger specific rules.
 */
function baseTrade(overrides = {}) {
  return {
    optionType: 'CE',
    entryPrice: 100,
    stopLoss: 60,          // premium SL fallback (below cap price of 80)
    target: 200,           // premium target not hit by default
    highWaterMark: 100,    // no trailing activated
    trailingActivationPct: 30,
    trailingStop: 10,
    vixAtEntry: 15,
    maxPremiumLossPct: 20, // capPrice = 80
    ...overrides,
  };
}

/** Snapshot that doesn't trigger any rule on baseTrade */
function baseSnap(overrides = {}) {
  return {
    worst: 85,             // above capPrice=80 and stopLoss=60
    best: 110,             // below target=200
    spotWorst: null,       // no structural SL
    currentVix: 15,        // equals vixAtEntry, no spike
    currentTime: makeTime(10, 0),   // before cutoff
    ageMinutes: 30,
    ...overrides,
  };
}

// ─── Rule 0: hard-premium-stop ────────────────────────────────────────────────

test('evaluateExit rule 0: hard-premium-stop fires when worst <= capPrice (20% loss)', () => {
  const trade = baseTrade();
  const snap = baseSnap({ worst: 79 }); // capPrice = 80, 79 <= 80 → triggers
  const result = evaluateExit(trade, snap);
  assert.ok(result, 'should exit');
  assert.equal(result.reason, 'hard-premium-stop');
  assert.equal(result.exitPrice, 80); // fills at capPrice
});

test('evaluateExit rule 0: does NOT fire when worst is exactly at capPrice + 1 tick', () => {
  const trade = baseTrade();
  const snap = baseSnap({ worst: 81 }); // just above capPrice=80
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

test('evaluateExit rule 0: respects custom maxPremiumLossPct', () => {
  const trade = baseTrade({ maxPremiumLossPct: 10 }); // capPrice = 90
  const snap = baseSnap({ worst: 89 });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'hard-premium-stop');
  assert.equal(result?.exitPrice, 90);
});

// ─── Rule 1: structural-stop-loss ────────────────────────────────────────────

test('evaluateExit rule 1: structural-stop-loss fires for CE when spot falls to stopLossIndex', () => {
  const trade = baseTrade({ stopLossIndex: 24000, optionType: 'CE' });
  const snap = baseSnap({
    worst: 85,
    spotWorst: 23990, // below stopLossIndex=24000
    currentVix: 15,
  });
  const result = evaluateExit(trade, snap);
  assert.ok(result);
  assert.equal(result.reason, 'structural-stop-loss');
  assert.equal(result.exitPrice, 85); // premium at time of SL breach
});

test('evaluateExit rule 1: structural-stop-loss fires for PE when spot rises to stopLossIndex', () => {
  const trade = baseTrade({ stopLossIndex: 25000, optionType: 'PE' });
  const snap = baseSnap({
    worst: 85,
    spotWorst: 25010, // above stopLossIndex=25000
    currentVix: 15,
  });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'structural-stop-loss');
});

test('evaluateExit rule 1: does NOT fire for CE when spot stays above stopLossIndex', () => {
  const trade = baseTrade({ stopLossIndex: 24000, optionType: 'CE' });
  const snap = baseSnap({ worst: 85, spotWorst: 24010 });
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

test('evaluateExit rule 1: premium fallback fires when stopLoss breached and no spotWorst', () => {
  const trade = baseTrade({ stopLoss: 90, maxPremiumLossPct: 5 }); // capPrice = 95
  const snap = baseSnap({ worst: 96, spotWorst: null }); // worst=96 > capPrice=95 but < stopLoss=90? No: 96 > 90, not breached.
  // Let's use worst=89 which is < stopLoss=90 but > capPrice=95? capPrice = 100*0.95=95. 89 < 95 → rule 0 fires.
  // Use different values: capPrice=80 (20%), stopLoss=85, worst=84
  const trade2 = baseTrade({ stopLoss: 85, stopLossIndex: null, maxPremiumLossPct: 20 });
  const snap2 = baseSnap({ worst: 84, spotWorst: null }); // 84 > capPrice=80, 84 < stopLoss=85 → rule 1
  const result = evaluateExit(trade2, snap2);
  assert.equal(result?.reason, 'structural-stop-loss');
  assert.equal(result?.exitPrice, 85); // fills at stopLoss
});

// ─── Rule 2: premium-target ───────────────────────────────────────────────────

test('evaluateExit rule 2: premium-target fires when best >= target', () => {
  const trade = baseTrade({ target: 150 });
  const snap = baseSnap({ worst: 85, best: 155 });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'premium-target');
  assert.equal(result?.exitPrice, 150);
});

test('evaluateExit rule 2: uses default 1.5x entryPrice when trade.target not set', () => {
  const trade = baseTrade({ target: undefined });
  const snap = baseSnap({ worst: 85, best: 155 }); // default target = 100 * 1.5 = 150
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'premium-target');
  assert.equal(result?.exitPrice, 150);
});

test('evaluateExit rule 2: does NOT fire when best is just below target', () => {
  const trade = baseTrade({ target: 150 });
  const snap = baseSnap({ worst: 85, best: 149 });
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

// ─── Rule 3: trailing-stop ────────────────────────────────────────────────────

test('evaluateExit rule 3: trailing-stop fires after HWM reaches activation threshold', () => {
  const trade = baseTrade({
    highWaterMark: 125,     // 25% peak gain (entryPrice=100)
    trailingActivationPct: 20, // activated at 20% ✓
    trailingStop: 10,       // trail = 125 * 0.90 = 112.5
    target: 200,
  });
  const snap = baseSnap({ worst: 112, best: 112 }); // 112 <= 112.5 → fires
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'trailing-stop');
  assert.equal(result?.exitPrice, 112.5);
});

test('evaluateExit rule 3: trailing-stop does NOT fire before activation threshold', () => {
  const trade = baseTrade({
    highWaterMark: 115,     // 15% gain — below 20% activation
    trailingActivationPct: 20,
    trailingStop: 10,
    target: 200,
  });
  const snap = baseSnap({ worst: 100, best: 100 });
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

test('evaluateExit rule 3: trailing-stop does NOT fire when worst stays above trail', () => {
  const trade = baseTrade({
    highWaterMark: 130,     // 30% gain → activated
    trailingActivationPct: 20,
    trailingStop: 10,       // trail = 130 * 0.90 = 117
    target: 200,
  });
  const snap = baseSnap({ worst: 118, best: 118 }); // 118 > 117 → no fire
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

// ─── Rule 4: vix-spike-exit ───────────────────────────────────────────────────

test('evaluateExit rule 4: vix-spike-exit fires when VIX rises > 10% above entry VIX', () => {
  const trade = baseTrade({ vixAtEntry: 15 });
  // threshold: 15 * 1.10 = 16.5, so 17 > 16.5 → fires
  const snap = baseSnap({ worst: 85, best: 110, currentVix: 17 });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'vix-spike-exit');
  assert.equal(result?.exitPrice, 85);
});

test('evaluateExit rule 4: does NOT fire at exactly 10% VIX rise (boundary)', () => {
  const trade = baseTrade({ vixAtEntry: 15 });
  const snap = baseSnap({ worst: 85, best: 110, currentVix: 16.5 }); // exactly 1.10x, NOT >
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

test('evaluateExit rule 4: does NOT fire when no entry VIX recorded', () => {
  const trade = baseTrade({ vixAtEntry: null });
  const snap = baseSnap({ worst: 85, best: 110, currentVix: 25 });
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

// ─── Rule 5: intraday-cutoff ─────────────────────────────────────────────────

test('evaluateExit rule 5: intraday-cutoff fires at exactly 15:20', () => {
  const trade = baseTrade();
  const snap = baseSnap({ currentTime: makeTime(15, 20) });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'intraday-cutoff');
});

test('evaluateExit rule 5: intraday-cutoff fires at 15:25', () => {
  const trade = baseTrade();
  const snap = baseSnap({ currentTime: makeTime(15, 25) });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'intraday-cutoff');
});

test('evaluateExit rule 5: does NOT fire at 15:19', () => {
  const trade = baseTrade();
  const snap = baseSnap({ currentTime: makeTime(15, 19) });
  const result = evaluateExit(trade, snap);
  assert.equal(result, null);
});

// ─── Rule priority ordering ───────────────────────────────────────────────────

test('evaluateExit: rule 0 (hard-premium-stop) fires before rule 1 (structural SL)', () => {
  // Both rule 0 and rule 1 would trigger, but rule 0 has priority
  const trade = baseTrade({
    maxPremiumLossPct: 20,  // capPrice = 80
    stopLossIndex: 24000,
    optionType: 'CE',
  });
  const snap = baseSnap({
    worst: 79,       // below capPrice=80 → rule 0
    spotWorst: 23990, // below stopLossIndex → rule 1
  });
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'hard-premium-stop');
});

test('evaluateExit: rule 2 (target) fires before rule 3 (trailing)', () => {
  const trade = baseTrade({
    target: 120,
    highWaterMark: 130,
    trailingActivationPct: 20,
    trailingStop: 10, // trail = 130 * 0.9 = 117
  });
  const snap = baseSnap({ worst: 116, best: 125 }); // best=125 >= target=120 → rule 2
  const result = evaluateExit(trade, snap);
  assert.equal(result?.reason, 'premium-target');
});

// ─── null return ─────────────────────────────────────────────────────────────

test('evaluateExit: returns null when no rule fires', () => {
  const result = evaluateExit(baseTrade(), baseSnap());
  assert.equal(result, null);
});

// ─── applyBreakevenShield ─────────────────────────────────────────────────────

test('applyBreakevenShield: activates at exactly 5% profit', () => {
  const trade = { entryPrice: 100, stopLoss: 60 };
  const newSL = applyBreakevenShield(trade, 105); // 5% gain → activates
  assert.ok(newSL != null);
  assert.equal(newSL, 100.5);
  assert.equal(trade.breakevenShieldActive, true);
  assert.equal(trade.maxPremiumLossPct, 0); // hard cap at entry
  assert.equal(trade.originalSL, 60);
});

test('applyBreakevenShield: does NOT activate below 5% profit', () => {
  const trade = { entryPrice: 100, stopLoss: 60 };
  const result = applyBreakevenShield(trade, 104.9); // just below 5%
  assert.equal(result, null);
  assert.ok(!trade.breakevenShieldActive);
});

test('applyBreakevenShield: idempotent — second call is a no-op', () => {
  const trade = { entryPrice: 100, stopLoss: 60 };
  applyBreakevenShield(trade, 110);
  const before = trade.stopLoss;
  const second = applyBreakevenShield(trade, 120); // already active
  assert.equal(second, null);
  assert.equal(trade.stopLoss, before); // unchanged
});

test('applyBreakevenShield: does not move SL backwards (new SL <= existing SL)', () => {
  // If an existing SL is already above entry+0.5, do not downgrade it
  const trade = { entryPrice: 100, stopLoss: 102 }; // SL already above entry+0.5=100.5
  const result = applyBreakevenShield(trade, 110);
  assert.equal(result, null); // returns null — no change needed
  assert.equal(trade.stopLoss, 102); // preserved
});

test('applyBreakevenShield: does not fire when no entryPrice', () => {
  const trade = { stopLoss: 60 };
  const result = applyBreakevenShield(trade, 110);
  assert.equal(result, null);
});
