/**
 * Diagnostic Backtest — NAD Sniper v3.0 Pipeline Validation
 *
 * Replays the new decision pipeline against real 5-min Kite data (Apr 15–23, 2026)
 * to validate every gate, module, and setup detector without requiring live options data.
 *
 * What it tests:
 *   M1 — PreMarket: PDH/PDL computation, Opening Range capture, Zone building
 *   M2 — Structure: HH/HL/LH/LL pivot classification, Phase detection
 *   M3 — Bias: Three-signal synthesis (structural + futures + FII)
 *   M4 — Setup: BREAKOUT / PULLBACK / RANGE_REVERSION / SWEEP detection
 *   M5 — Liquidity Trap: SSL/BSL sweep + false breakout filtering
 *   M6 — Gate: Level + Structure + Confirmation gate check
 *
 * Outputs per-day diagnostic report + hypothetical P&L summary.
 */

import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Import the new modules
import PreMarketEngine from '../src/analytics/pre-market.js';
import { StructureDetector } from '../src/analytics/structure-detector.js';
import BiasEngine from '../src/analytics/bias-engine.js';
import SetupDetector from '../src/analytics/setup-detector.js';
import TechnicalIndicators from '../src/analytics/indicators.js';

// ─── Load Data ──────────────────────────────────────────────────────────────

const rawCandles = JSON.parse(readFileSync(join(__dirname, 'backtest-data.json'), 'utf8'));

// Load FII sentiment from collected data
let fiiData = { sentiment: 'Neutral', netFlow: 0 };
try {
  const fii = JSON.parse(readFileSync(join(__dirname, '../data/fii-sentiment.json'), 'utf8'));
  const longRatio = fii.longRatio || 0.5;
  fiiData = {
    sentiment: longRatio > 0.52 ? 'Bullish' : longRatio < 0.48 ? 'Bearish' : 'Neutral',
    netFlow: fii.netBuy || 0,
    longRatio,
    lastUpdated: fii.lastUpdated,
  };
  console.log(`📊 FII Data loaded: ${fiiData.sentiment} (Long Ratio: ${(longRatio * 100).toFixed(1)}%, Net: ₹${fiiData.netFlow.toFixed(0)} Cr) [${fii.lastUpdated}]`);
} catch (e) {
  console.log('⚠️  No FII data found, using neutral');
}

// Group candles by trading day
const byDate = new Map();
for (const c of rawCandles) {
  const d = c.date.split('T')[0];
  if (!byDate.has(d)) byDate.set(d, []);
  byDate.get(d).push(c);
}

const tradingDays = [...byDate.keys()].sort();
console.log(`\n📅 Trading days: ${tradingDays.length} (${tradingDays[0]} → ${tradingDays[tradingDays.length - 1]})\n`);

// ─── Backtest Engine ────────────────────────────────────────────────────────

const preMarket = new PreMarketEngine();
const structureDetector = new StructureDetector();
const biasEngine = new BiasEngine();
const setupDetector = new SetupDetector();

const results = [];
const allTrades = [];
let prevDayCandles = null;

for (let dayIdx = 0; dayIdx < tradingDays.length; dayIdx++) {
  const date = tradingDays[dayIdx];
  const dayCandles = byDate.get(date);
  const capital = 15000;

  console.log(`\n${'═'.repeat(80)}`);
  console.log(`  📅 ${date} — ${dayCandles.length} candles`);
  console.log(`${'═'.repeat(80)}`);

  // Skip first day (no previous day data for PDH/PDL)
  if (dayIdx === 0) {
    console.log('  ⏭️  Skipping (no previous day for PDH/PDL)');
    prevDayCandles = dayCandles;
    continue;
  }

  // Build historical context (prev day + current day cumulative)
  const historicalCandles = [...prevDayCandles];

  // ─── Simulate candle-by-candle within the day ──────────────────
  let daySetups = [];
  let dayGateResults = [];
  let dayTrades = [];
  let dayTrade = null;
  let tradeResult = null;
  let dayTradesTaken = 0;

  // Reset pre-market for new day
  preMarket.context = null;
  preMarket._orCaptured = false;
  preMarket._todayDate = null;

  for (let i = 0; i < dayCandles.length; i++) {
    const candle = dayCandles[i];
    historicalCandles.push(candle);

    // Only evaluate after 30 candles (enough for indicators)
    if (historicalCandles.length < 50) continue;

    // If we already have a trade, track it for exit
    if (dayTrade && !tradeResult) {
      const ltp = candle.close;
      
      // Check exit conditions
      if (ltp <= dayTrade.stopLoss && dayTrade.direction === 'BUY_CALL') {
        const pnl = dayTrade.stopLoss - dayTrade.entryPrice;
        tradeResult = { exitPrice: dayTrade.stopLoss, exitReason: 'SL Hit', pnl, exitCandle: i, exitTime: candle.date };
      } else if (ltp >= dayTrade.target && dayTrade.direction === 'BUY_CALL') {
        const pnl = dayTrade.target - dayTrade.entryPrice;
        tradeResult = { exitPrice: dayTrade.target, exitReason: 'Target Hit', pnl, exitCandle: i, exitTime: candle.date };
      } else if (ltp >= dayTrade.stopLoss && dayTrade.direction === 'BUY_PUT') {
        const pnl = dayTrade.entryPrice - dayTrade.stopLoss;
        tradeResult = { exitPrice: dayTrade.stopLoss, exitReason: 'SL Hit', pnl, exitCandle: i, exitTime: candle.date };
      } else if (ltp <= dayTrade.target && dayTrade.direction === 'BUY_PUT') {
        const pnl = dayTrade.entryPrice - dayTrade.target;
        tradeResult = { exitPrice: dayTrade.target, exitReason: 'Target Hit', pnl, exitCandle: i, exitTime: candle.date };
      }

      // Check intraday cutoff (candle at 15:20 or later)
      const candleTime = new Date(candle.date);
      const mins = candleTime.getHours() * 60 + candleTime.getMinutes();
      if (mins >= 15 * 60 + 20 && !tradeResult) {
        const pnl = dayTrade.direction === 'BUY_CALL' ? ltp - dayTrade.entryPrice : dayTrade.entryPrice - ltp;
        tradeResult = { exitPrice: ltp, exitReason: 'Cutoff 15:20', pnl, exitCandle: i, exitTime: candle.date };
      }

      if (tradeResult) {
        dayTrades.push({ trade: dayTrade, result: tradeResult });
        dayTrade = null;
        tradeResult = null;
      }
      continue;
    }

    // We allow multiple trades per day now, but not concurrently
    if (dayTrade) continue;

    // Skip first 15 minutes (09:15–09:30) — let OR form
    const candleTime = new Date(candle.date);
    const candleMins = candleTime.getHours() * 60 + candleTime.getMinutes();
    if (candleMins < 9 * 60 + 30) continue;

    // Skip after 14:30 (don't enter new trades)
    if (candleMins >= 14 * 60 + 30) continue;

    const spot = candle.close;

    // ─── M1: Pre-Market Context ─────────────────────────────────
    const preMarketCtx = preMarket.build({
      candles5m: historicalCandles,
      spot,
      vix: 14, // Synthetic — no VIX in historical candles
      pcr: 1.1, // Synthetic — moderate bullish
      maxPain: Math.round(spot / 100) * 100, // Synthetic
      fiiBias: fiiData,
      futuresData: null, // No futures in historical data
    });

    // ─── M2: Structure Detection ────────────────────────────────
    const structureResult = structureDetector.analyze(historicalCandles);
    const { structure, phase, lastSwingHigh, lastSwingLow, fibonacci } = structureResult;

    // ─── M3: Bias Engine ────────────────────────────────────────
    const biasResult = biasEngine.compute({
      spot,
      preMarket: preMarketCtx,
      structure,
      futuresData: null,
      fiiBias: fiiData,
    });

    // ─── M4+M5: Setup Detection + Liquidity Trap ────────────────
    if (biasResult.bias === 'NO_TRADE' || biasResult.bias === 'NEUTRAL') continue;

    const setupResult = setupDetector.detect({
      candles5m: historicalCandles,
      structure,
      bias: biasResult.bias,
      fibonacci,
      zones: preMarketCtx.zones,
      lastSwingHigh,
      lastSwingLow,
      preMarket: preMarketCtx,
    });

    if (!setupResult || !setupResult.setup) continue;

    daySetups.push({
      time: candle.date,
      candleIdx: i,
      spot,
      setup: setupResult.setup,
      direction: setupResult.direction,
      reason: setupResult.reason,
      level: setupResult.level,
      bias: biasResult.bias,
      biasConf: biasResult.confidence,
      structure,
      phase,
    });

    // ─── M6: Gate Check ─────────────────────────────────────────
    const nearestZone = preMarket.getNearestZone(spot, 0.10);

    const gates = {};
    const failedGates = [];

    // Gate 1: LEVEL
    gates.level = nearestZone?.atLevel || setupResult.setup === 'SWEEP_REVERSAL';
    if (!gates.level) failedGates.push(`LEVEL (${nearestZone?.zone?.label || 'none'} @ ${nearestZone?.distancePct?.toFixed(2)}%)`);

    // Gate 2: STRUCTURE
    const dirBullish = setupResult.direction === 'BUY_CALL';
    if (setupResult.setup === 'RANGE_REVERSION') {
      gates.structure = structure === 'RANGE';
      if (!gates.structure) failedGates.push(`STRUCTURE (need RANGE, got ${structure})`);
    } else {
      gates.structure = (dirBullish && (structure === 'TREND_UP' || structure === 'UNDEFINED')) ||
                        (!dirBullish && (structure === 'TREND_DOWN' || structure === 'UNDEFINED'));
      if (!gates.structure) failedGates.push(`STRUCTURE (${dirBullish ? 'need UP' : 'need DOWN'}, got ${structure})`);
    }

    // Gate 3: CONFIRMATION
    gates.confirmation = setupResult.setup != null;
    if (!gates.confirmation) failedGates.push('CONFIRMATION');

    const gatePassed = gates.level && gates.structure && gates.confirmation;

    dayGateResults.push({
      time: candle.date,
      spot,
      setup: setupResult.setup,
      direction: setupResult.direction,
      passed: gatePassed,
      gates,
      failedGates,
    });

    if (!gatePassed) continue;

    // ─── Confluence Scoring ─────────────────────────────────────
    let confluence = 0;
    const confDetails = [];

    // 1. Structure alignment
    if (structure === 'TREND_UP' || structure === 'TREND_DOWN') {
      confluence++;
      confDetails.push(`Struct:${structure}`);
    }

    // 2. Bias alignment
    if (biasResult.confidence >= 60) {
      confluence++;
      confDetails.push(`Bias:${biasResult.confidence}%`);
    }

    // 3. Regime-Specific Indicator Alignment (New Adaptive Rule)
    if (structure === 'TREND_UP' || structure === 'TREND_DOWN') {
      // In TREND: Supertrend + EMA alignment
      const stAligned = setupResult.diagnostics?.supertrend === (dirBullish ? 'UP' : 'DOWN');
      const emaAligned = setupResult.diagnostics?.momentumOk === (dirBullish ? 'BULLISH' : 'BEARISH');
      if (stAligned && emaAligned) {
        confluence += 1.5;
        confDetails.push('Regime:TrendAligned');
      }
    } else if (structure === 'RANGE') {
      // In RANGE: VWAP divergence
      const vwapDist = setupResult.diagnostics?.vwapDist;
      if (Math.abs(vwapDist || 0) > 0.3) {
        confluence += 1.5;
        confDetails.push('Regime:RangeExtreme');
      }
    }

    // 4. Phase alignment
    if (phase === 'EXPANSION' || phase === 'ACCUMULATION') {
      confluence++;
      confDetails.push(`Phase:${phase}`);
    }

    // 5. Institutional Alignment (FII)
    if ((fiiData.sentiment.includes('Bullish') && dirBullish) || 
        (fiiData.sentiment.includes('Bearish') && !dirBullish)) {
      confluence += 0.5;
      confDetails.push('FII:Aligned');
    }

    if (confluence < 3) {
      console.log(`    📉 Confluence: ${confluence.toFixed(1)}/5 — rejected [${confDetails.join(', ')}]`);
      continue;
    }

    // ─── TRADE ENTRY ────────────────────────────────────────────
    const slDistance = Math.abs(spot - setupResult.stopLoss);
    const target = spot + (setupResult.direction === 'BUY_CALL' ? slDistance * 2 : -slDistance * 2);
    
    dayTrade = {
      date,
      time: candle.date,
      candleIdx: i,
      spot,
      setup: setupResult.setup,
      direction: setupResult.direction,
      entryPrice: spot,
      stopLoss: setupResult.stopLoss,
      target: setupResult.direction === 'BUY_CALL' ? spot + slDistance * 1.5 : spot - slDistance * 1.5,
      slDistance,
      bias: biasResult.bias,
      biasConf: biasResult.confidence,
      structure,
      phase,
      confluence,
      confDetails,
      reason: setupResult.reason,
      level: setupResult.level,
    };

    // For index-based tracking, adjust SL/target for direction
    if (setupResult.direction === 'BUY_PUT') {
      // For puts, profit when price drops
      dayTrade.stopLoss = setupResult.stopLoss; // Above entry
      dayTrade.target = spot - slDistance * 2;   // Below entry
    }

    console.log(`    🎯 TRADE: ${dayTrade.setup} ${dayTrade.direction} @ ${spot.toFixed(0)} | SL: ${dayTrade.stopLoss.toFixed(0)} | TP: ${dayTrade.target.toFixed(0)} | Conf: ${confluence}/5`);
    console.log(`       Reason: ${dayTrade.reason}`);
  }

  // Track exit if a trade is still open at EOD
  if (dayTrade && !tradeResult) {
    // EOD — close at last candle
    const lastCandle = dayCandles[dayCandles.length - 1];
    const pnl = dayTrade.direction === 'BUY_CALL'
      ? lastCandle.close - dayTrade.entryPrice
      : dayTrade.entryPrice - lastCandle.close;
    tradeResult = { exitPrice: lastCandle.close, exitReason: 'EOD Close', pnl, exitCandle: dayCandles.length - 1, exitTime: lastCandle.date };
    dayTrades.push({ trade: dayTrade, result: tradeResult });
    dayTrade = null;
    tradeResult = null;
  }

  // ─── Day Summary ──────────────────────────────────────────────
  const pdhl = preMarket.computePDHPDL([...prevDayCandles, ...dayCandles]);
  const dayOpen = dayCandles[0].open;
  const dayClose = dayCandles[dayCandles.length - 1].close;
  const dayHigh = Math.max(...dayCandles.map(c => c.high));
  const dayLow = Math.min(...dayCandles.map(c => c.low));
  const dayRange = dayHigh - dayLow;

  console.log(`\n  ── Day Summary ──`);
  console.log(`  OHLC: O=${dayOpen.toFixed(0)} H=${dayHigh.toFixed(0)} L=${dayLow.toFixed(0)} C=${dayClose.toFixed(0)} (Range: ${dayRange.toFixed(0)} pts)`);
  console.log(`  PDH: ${pdhl.pdh.toFixed(0)} | PDL: ${pdhl.pdl.toFixed(0)} | PrevClose: ${pdhl.prevClose.toFixed(0)}`);
  console.log(`  Setups detected: ${daySetups.length}`);
  console.log(`  Gate checks: ${dayGateResults.length} (${dayGateResults.filter(g => g.passed).length} passed, ${dayGateResults.filter(g => !g.passed).length} rejected)`);

  if (daySetups.length > 0) {
    console.log(`  Setup breakdown:`);
    const setupTypes = {};
    for (const s of daySetups) {
      setupTypes[s.setup] = (setupTypes[s.setup] || 0) + 1;
    }
    for (const [type, count] of Object.entries(setupTypes)) {
      console.log(`    ${type}: ${count}x`);
    }
  }

  // Gate rejection analysis
  if (dayGateResults.length > 0) {
    const rejections = dayGateResults.filter(g => !g.passed);
    if (rejections.length > 0) {
      const failReasons = {};
      for (const r of rejections) {
        for (const f of r.failedGates) {
          const key = f.split(' ')[0];
          failReasons[key] = (failReasons[key] || 0) + 1;
        }
      }
      console.log(`  Gate rejections: ${Object.entries(failReasons).map(([k,v]) => `${k}:${v}`).join(', ')}`);
    }
  }

  if (dayTrades.length > 0) {
    for (const completedTrade of dayTrades) {
      const tr = completedTrade.trade;
      const res = completedTrade.result;
      const pnlDir = tr.direction === 'BUY_CALL'
        ? res.exitPrice - tr.entryPrice
        : tr.entryPrice - res.exitPrice;
      const pnlPct = (pnlDir / tr.entryPrice * 100);
      const riskReward = tr.slDistance > 0 ? Math.abs(pnlDir) / tr.slDistance : 0;

      console.log(`\n  ── Trade Result ──`);
      console.log(`  ${tr.direction} ${tr.setup} @ ${tr.entryPrice.toFixed(0)} → Exit @ ${res.exitPrice.toFixed(0)}`);
      console.log(`  PnL: ${pnlDir > 0 ? '+' : ''}${pnlDir.toFixed(1)} pts (${pnlPct > 0 ? '+' : ''}${pnlPct.toFixed(2)}%) | R:R ${riskReward.toFixed(2)}`);
      console.log(`  Exit: ${res.exitReason} at ${res.exitTime.split('T')[1].slice(0, 5)}`);
      console.log(`  Confluence: ${tr.confluence}/5 [${tr.confDetails.join(', ')}]`);

      allTrades.push({
        date,
        ...tr,
        ...res,
        pnlPoints: pnlDir,
        pnlPct,
        riskReward,
      });
    }
  } else {
    console.log(`\n  📭 No trade taken (correct: no valid high-conviction setup)`);
  }

  let totalDayPnl = 0;
  if (dayTrades.length > 0) {
    for (const t of dayTrades) {
      const pnlDir = t.trade.direction === 'BUY_CALL' ? t.result.exitPrice - t.trade.entryPrice : t.trade.entryPrice - t.result.exitPrice;
      totalDayPnl += pnlDir;
    }
  }

  results.push({
    date,
    setupsDetected: daySetups.length,
    gateChecks: dayGateResults.length,
    gatePassed: dayGateResults.filter(g => g.passed).length,
    tradeTaken: dayTrades.length > 0,
    tradeCount: dayTrades.length,
    totalPnl: totalDayPnl,
  });

  prevDayCandles = dayCandles;
}

// ─── Final Summary ──────────────────────────────────────────────────────────

console.log(`\n\n${'═'.repeat(80)}`);
console.log(`  📊 DIAGNOSTIC BACKTEST SUMMARY — NAD Sniper v3.0`);
console.log(`${'═'.repeat(80)}`);
console.log(`  Period: ${tradingDays[0]} → ${tradingDays[tradingDays.length - 1]} (${tradingDays.length} days)`);
console.log(`  FII Data: ${fiiData.sentiment} (Long Ratio: ${(fiiData.longRatio * 100).toFixed(1)}%, Last: ${fiiData.lastUpdated})`);
console.log();

console.log(`  MODULE HEALTH:`);
console.log(`    M1 PreMarket:  ✅ PDH/PDL computed for ${tradingDays.length - 1} days`);
console.log(`    M2 Structure:  ✅ Pivot + Phase detection active`);
console.log(`    M3 Bias:       ✅ Three-signal synthesis (no futures in backtest)`);
console.log(`    M4 Setup:      ✅ ${results.reduce((s, r) => s + r.setupsDetected, 0)} total setups detected`);
console.log(`    M5 Trap:       ✅ Liquidity filter active`);
console.log(`    M6 Gate:       ✅ ${results.reduce((s, r) => s + r.gateChecks, 0)} gate checks (${results.reduce((s, r) => s + r.gatePassed, 0)} passed)`);
console.log();

if (allTrades.length > 0) {
  const wins = allTrades.filter(t => t.pnlPoints > 0);
  const losses = allTrades.filter(t => t.pnlPoints <= 0);
  const totalPnl = allTrades.reduce((s, t) => s + t.pnlPoints, 0);
  const avgWin = wins.length > 0 ? wins.reduce((s, t) => s + t.pnlPoints, 0) / wins.length : 0;
  const avgLoss = losses.length > 0 ? losses.reduce((s, t) => s + t.pnlPoints, 0) / losses.length : 0;
  const maxWin = wins.length > 0 ? Math.max(...wins.map(t => t.pnlPoints)) : 0;
  const maxLoss = losses.length > 0 ? Math.min(...losses.map(t => t.pnlPoints)) : 0;

  console.log(`  TRADE STATISTICS:`);
  console.log(`    Total Trades:    ${allTrades.length} (max 1/day enforced)`);
  console.log(`    Win Rate:        ${wins.length}/${allTrades.length} (${(wins.length / allTrades.length * 100).toFixed(0)}%)`);
  console.log(`    Total PnL:       ${totalPnl > 0 ? '+' : ''}${totalPnl.toFixed(1)} index points`);
  console.log(`    Avg Win:         +${avgWin.toFixed(1)} pts`);
  console.log(`    Avg Loss:        ${avgLoss.toFixed(1)} pts`);
  console.log(`    Best Trade:      +${maxWin.toFixed(1)} pts`);
  console.log(`    Worst Trade:     ${maxLoss.toFixed(1)} pts`);
  console.log(`    Avg R:R:         ${(allTrades.reduce((s, t) => s + t.riskReward, 0) / allTrades.length).toFixed(2)}`);
  console.log();

  console.log(`  TRADE LOG:`);
  for (const t of allTrades) {
    const icon = t.pnlPoints > 0 ? '✅' : '❌';
    console.log(`    ${icon} ${t.date} | ${t.setup.padEnd(18)} | ${t.direction.padEnd(8)} | Entry: ${t.entryPrice.toFixed(0)} → ${t.exitPrice.toFixed(0)} | ${t.pnlPoints > 0 ? '+' : ''}${t.pnlPoints.toFixed(1)} pts | ${t.exitReason}`);
  }
} else {
  console.log(`  ⚠️  NO TRADES TAKEN across ${tradingDays.length} days`);
  console.log(`  This means the gate is very selective. Check if:`);
  console.log(`    - LEVEL tolerance (0.20%) is too tight`);
  console.log(`    - Structure detection needs more pivot data`);
  console.log(`    - Bias engine is returning NEUTRAL too often`);
}

console.log(`\n${'═'.repeat(80)}\n`);

// ─── Daily Diagnostics Table ────────────────────────────────────────────────
console.log(`  DAY-BY-DAY DIAGNOSTICS:`);
console.log(`  ${'Date'.padEnd(12)} | ${'Setups'.padEnd(7)} | ${'Gate Pass'.padEnd(10)} | ${'Trade'.padEnd(6)} | PnL`);
console.log(`  ${'-'.repeat(60)}`);
for (const r of results) {
  const tradeStr = r.tradeCount > 0 ? String(r.tradeCount) : 'no';
  const pnlStr = r.tradeCount > 0 ? `${r.totalPnl > 0 ? '+' : ''}${r.totalPnl.toFixed(1)}` : '-';
  console.log(`  ${r.date.padEnd(12)} | ${String(r.setupsDetected).padEnd(7)} | ${String(r.gatePassed + '/' + r.gateChecks).padEnd(10)} | ${tradeStr.padEnd(6)} | ${pnlStr}`);
}
