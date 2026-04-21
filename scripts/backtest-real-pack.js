/**
 * Backtest strategy variants against the latest real option data pack.
 * Entries use spot-derived signals; exits use actual option OHLC candles.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import SignalGenerator from '../src/analytics/signals.js';
import TechnicalIndicators from '../src/analytics/indicators.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('RealPackBacktest');
const PACK_DIR = path.resolve('data/historical/real');
const REPORT_DIR = path.resolve('data/backtests');
const LOT_SIZE = 65;

const baseParams = {
  capital: Number(process.env.REAL_BACKTEST_CAPITAL || 12000),
  minWarmupBars: Number(process.env.REAL_BACKTEST_WARMUP_BARS || 60),
  lotSize: Number(process.env.NIFTY_LOT_SIZE || LOT_SIZE)
};

const scenarios = [
  {
    name: 'ATM Balanced',
    strikeMode: 'ATM',
    otmOffset: 0,
    signalThreshold: 5,
    requiredConfirmations: 2,
    stopLossPct: 30,
    targetProfitPct: 45,
    maxVwapDist: 99,
    positionPct: 100
  },
  {
    name: 'OTM Conservative Filter',
    strikeMode: 'OTM',
    otmOffset: 1,
    signalThreshold: 6,
    requiredConfirmations: 3,
    stopLossPct: 30,
    targetProfitPct: 50,
    maxVwapDist: 0.8,
    positionPct: 100
  },
  {
    name: 'ITM Defensive',
    strikeMode: 'ITM',
    otmOffset: 1,
    signalThreshold: 5,
    requiredConfirmations: 3,
    stopLossPct: 25,
    targetProfitPct: 35,
    maxVwapDist: 1.2,
    positionPct: 100
  },
  {
    name: 'ATM Strict',
    strikeMode: 'ATM',
    otmOffset: 0,
    signalThreshold: 7,
    requiredConfirmations: 3,
    stopLossPct: 25,
    targetProfitPct: 40,
    maxVwapDist: 0.8,
    positionPct: 100
  }
];

function main() {
  const packPath = latestPackPath();
  const pack = JSON.parse(readFileSync(packPath, 'utf-8'));
  const results = scenarios.map(scenario => runScenario(pack, { ...baseParams, ...scenario }));
  const ranked = [...results].sort(compareScenarios);
  const readiness = evaluateReadiness(ranked[0]?.metrics);

  if (!existsSync(REPORT_DIR)) mkdirSync(REPORT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(REPORT_DIR, `real-pack-comparison-${stamp}.json`);
  writeFileSync(reportPath, JSON.stringify({
    generatedAt: new Date().toISOString(),
    packPath,
    packSummary: summarizePack(pack),
    readiness,
    scenarios: ranked
  }, null, 2));

  console.log('--- REAL OPTION STRATEGY COMPARISON ---');
  console.log(`Pack:   ${packPath}`);
  console.table(ranked.map(result => ({
    scenario: result.name,
    trades: result.metrics.totalTrades,
    winRate: result.metrics.winRate ?? 'n/a',
    pnl: result.metrics.totalPnl ?? 'n/a',
    retPct: result.metrics.returnPct ?? 'n/a',
    maxDD: result.metrics.maxDrawdownPct ?? 'n/a',
    pf: result.metrics.profitFactor ?? 'n/a',
    ready: result.readiness.passed ? 'YES' : 'NO'
  })));
  console.log(`Best:   ${ranked[0]?.name || 'none'}`);
  console.log(`Gate:   ${readiness.passed ? 'PASS' : 'FAIL'} - ${readiness.reason}`);
  console.log(`Report: ${reportPath}`);
}

function runScenario(pack, params) {
  const spotCandles = pack.spot.candles;
  const optionIndex = buildOptionIndex(pack.options);
  const trades = [];
  let open = null;

  for (let i = params.minWarmupBars; i < spotCandles.length; i++) {
    const bar = spotCandles[i];
    const ts = minuteKey(bar.date);

    if (open) {
      const optBar = open.option.timeIndex.get(ts);
      if (!optBar) continue;

      const sl = +(open.entryPrice * (1 - params.stopLossPct / 100)).toFixed(2);
      const tp = +(open.entryPrice * (1 + params.targetProfitPct / 100)).toFixed(2);
      const mins = new Date(bar.date).getHours() * 60 + new Date(bar.date).getMinutes();

      if (optBar.low <= sl) {
        closeTrade(open, sl, bar.date, 'STOP_LOSS', trades);
        open = null;
      } else if (optBar.high >= tp) {
        closeTrade(open, tp, bar.date, 'TARGET', trades);
        open = null;
      } else if (mins >= 15 * 60 + 20) {
        closeTrade(open, optBar.close, bar.date, 'INTRADAY_CUTOFF', trades);
        open = null;
      }
      continue;
    }

    const window = spotCandles.slice(Math.max(0, i - 200), i + 1);
    const signal = SignalGenerator.generate(window, null, {
      backtestMode: true,
      threshold: params.signalThreshold,
      candles75: TechnicalIndicators.resample(window, 15),
      maxVwapDist: params.maxVwapDist
    });

    if (signal.direction === 'NEUTRAL') continue;
    if (signal.confirmations < params.requiredConfirmations) continue;

    const optionType = signal.direction === 'BUY_CALL' ? 'CE' : 'PE';
    const targetStrike = selectStrike(bar.close, optionType, params);
    const option = optionIndex.get(`${optionType}:${targetStrike}`);
    const optBar = option?.timeIndex.get(ts);
    if (!option || !optBar || optBar.close <= 0) continue;

    const equity = params.capital + trades.reduce((sum, trade) => sum + trade.pnl, 0);
    const maxCapital = equity * (params.positionPct / 100);
    const cost = optBar.close * params.lotSize;
    if (cost > maxCapital || cost > equity) continue;

    open = {
      entryDate: bar.date,
      optionType,
      symbol: option.tradingsymbol,
      strike: option.strike,
      entryPrice: optBar.close,
      quantity: params.lotSize,
      signal: signal.direction,
      score: signal.score,
      confirmations: signal.confirmations,
      option
    };
  }

  if (open) {
    closeTrade(open, open.entryPrice, spotCandles.at(-1).date, 'END_OF_DATA', trades);
  }

  const cleanedTrades = trades.map(({ option, ...trade }) => trade);
  const metrics = computeMetrics(cleanedTrades, params.capital);
  return {
    name: params.name,
    params,
    metrics,
    readiness: evaluateReadiness(metrics),
    trades: cleanedTrades
  };
}

function selectStrike(spot, optionType, params) {
  const atm = Math.round(spot / 50) * 50;
  if (params.strikeMode === 'ATM') return atm;
  if (params.strikeMode === 'OTM') {
    return optionType === 'CE' ? atm + params.otmOffset * 50 : atm - params.otmOffset * 50;
  }
  return optionType === 'CE' ? atm - params.otmOffset * 50 : atm + params.otmOffset * 50;
}

function buildOptionIndex(options) {
  const index = new Map();
  for (const option of options) {
    index.set(`${option.instrument_type}:${option.strike}`, {
      ...option,
      timeIndex: indexByTime(option.candles || [])
    });
  }
  return index;
}

function closeTrade(open, exitPrice, exitDate, exitReason, trades) {
  const pnl = +((exitPrice - open.entryPrice) * open.quantity).toFixed(0);
  trades.push({
    ...open,
    exitDate,
    exitPrice,
    exitReason,
    pnl,
    pnlPct: +(((exitPrice - open.entryPrice) / open.entryPrice) * 100).toFixed(1)
  });
}

function computeMetrics(trades, capital) {
  if (trades.length === 0) {
    return { totalTrades: 0, message: 'No trades triggered on the available real option pack.' };
  }

  const wins = trades.filter(t => t.pnl > 0);
  const losses = trades.filter(t => t.pnl <= 0);
  const totalPnl = trades.reduce((sum, t) => sum + t.pnl, 0);
  const grossWins = wins.reduce((sum, t) => sum + t.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, t) => sum + t.pnl, 0));
  const avgWin = wins.length ? grossWins / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;

  let equity = capital;
  let peak = capital;
  let maxDrawdownPct = 0;
  let maxConsecLosses = 0;
  let consecLosses = 0;

  for (const trade of trades) {
    equity += trade.pnl;
    peak = Math.max(peak, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, ((peak - equity) / peak) * 100);
    consecLosses = trade.pnl <= 0 ? consecLosses + 1 : 0;
    maxConsecLosses = Math.max(maxConsecLosses, consecLosses);
  }

  return {
    totalTrades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: +((wins.length / trades.length) * 100).toFixed(1),
    totalPnl,
    returnPct: +((totalPnl / capital) * 100).toFixed(1),
    finalCapital: capital + totalPnl,
    avgWin: +avgWin.toFixed(0),
    avgLoss: +avgLoss.toFixed(0),
    expectancy: +((totalPnl / trades.length)).toFixed(0),
    profitFactor: grossLoss > 0 ? +(grossWins / grossLoss).toFixed(2) : 999,
    maxDrawdownPct: +maxDrawdownPct.toFixed(1),
    maxConsecLosses
  };
}

function evaluateReadiness(metrics = {}) {
  const checks = [
    { name: 'sample_size', passed: (metrics.totalTrades || 0) >= 30, detail: 'Needs at least 30 real-option trades in sample' },
    { name: 'positive_pnl', passed: (metrics.totalPnl || 0) > 0, detail: 'Total P&L must be positive' },
    { name: 'profit_factor', passed: (metrics.profitFactor || 0) >= 1.3, detail: 'Profit factor must be >= 1.3' },
    { name: 'drawdown', passed: (metrics.maxDrawdownPct ?? 999) <= 15, detail: 'Max drawdown must be <= 15%' },
    { name: 'losing_streak', passed: (metrics.maxConsecLosses ?? 999) <= 3, detail: 'Max consecutive losses must be <= 3' }
  ];
  const failed = checks.filter(check => !check.passed);
  return {
    passed: failed.length === 0,
    reason: failed.length === 0 ? 'All robustness gates passed' : failed.map(check => check.name).join(', '),
    checks
  };
}

function compareScenarios(a, b) {
  const aPnl = a.metrics.totalPnl ?? -Infinity;
  const bPnl = b.metrics.totalPnl ?? -Infinity;
  const aDd = a.metrics.maxDrawdownPct ?? Infinity;
  const bDd = b.metrics.maxDrawdownPct ?? Infinity;
  const aPf = a.metrics.profitFactor ?? 0;
  const bPf = b.metrics.profitFactor ?? 0;
  return (bPnl - aPnl) || (aDd - bDd) || (bPf - aPf);
}

function summarizePack(pack) {
  return {
    generatedAt: pack.generatedAt,
    from: pack.from,
    to: pack.to,
    interval: pack.interval,
    expiry: pack.expiry,
    atmStrike: pack.atmStrike,
    spotCandles: pack.spot?.candles?.length || 0,
    optionContracts: pack.options?.length || 0,
    optionCandles: (pack.options || []).reduce((sum, option) => sum + (option.candles?.length || 0), 0)
  };
}

function latestPackPath() {
  const files = readdirSync(PACK_DIR)
    .filter(file => file.startsWith('nifty-option-pack-') && file.endsWith('.json'))
    .sort();
  if (files.length === 0) {
    throw new Error(`No history packs found in ${PACK_DIR}. Run npm run download-history first.`);
  }
  return path.join(PACK_DIR, files.at(-1));
}

function indexByTime(candles) {
  return new Map(candles.map(candle => [minuteKey(candle.date), candle]));
}

function minuteKey(date) {
  return new Date(date).toISOString().slice(0, 16);
}

main();
