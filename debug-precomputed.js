// Debug: run precomputed path with explicit config to see what happens
import { BacktestEngineV5 } from './src/analytics/backtest-v5.js';
import { DirectionalStrategy } from './src/strategies/directional.js';
import path from 'path';
import fs from 'fs';

const spotPath = path.resolve('data_bank/historical/nifty_spot_minute_wfa.json');
const vixPath = path.resolve('data_bank/historical/india_vix_minute_wfa.json');
const fiiPath = path.resolve('data_bank/historical/fii_historical.json');
const stratCfgPath = path.resolve('config/strategies.json');

process.stdout.write('Loading... ');
const minuteData = JSON.parse(fs.readFileSync(spotPath, 'utf8')).candles.map(c => ({ ...c, date: new Date(c.date) }));
const vixMap = new Map();
JSON.parse(fs.readFileSync(vixPath, 'utf8')).candles.forEach(c => vixMap.set(c.date, c.close));
const fiiHistory = fs.existsSync(fiiPath) ? JSON.parse(fs.readFileSync(fiiPath, 'utf8')) : {};
const strategyConfig = JSON.parse(fs.readFileSync(stratCfgPath, 'utf8'));
process.stdout.write('done\n');

const fromDate = '2022-01-01';
const toDate = '2022-01-03';
const filtered = minuteData.filter(c => {
  const d = c.date.toISOString().split('T')[0];
  return d >= fromDate && d <= toDate;
});

process.stdout.write(`Precomputing ${filtered.length} bars... `);
const states = await BacktestEngineV5.precomputeState(filtered, vixMap, fiiHistory, null);
process.stdout.write(`${states.length} states\n`);

const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
customConfig.indicators = { smc: { fvgMinSize: 5, swingLength: 1, atrPeriod: 14 }, vwap: { enabled: true, sdMultipliers: [1, 2, 3] }, rsi: null, supertrend: { multiplier: 2.5 }, ema: { fast: 9, medium: 21 } };

process.stdout.write('Running engine.run()... ');
const engine = new BacktestEngineV5(null, DirectionalStrategy, {});
const result = await engine.run({
  fromDate,
  toDate,
  capital: 100000,
  weeklyExpiry: 'Thursday',
  customConfig,
  confluenceMode: false,
  bypassRegimeGate: false,
  usePrecomputed: true,
  preComputedStates: states,
});
process.stdout.write('done\n');
console.log('Trades:', result.trades.length);
console.log('Engine rejections:', JSON.stringify(result.rejections.engine, null, 2));
console.log('Setup rejections:', JSON.stringify(result.rejections.setup, null, 2));
if (result.trades.length > 0) {
  console.log('PnL:', result.metrics.totalPnl);
  console.log('First 3 trades:', result.trades.slice(0,3).map(t => ({ date: t.entryDate, setup: t.setup, direction: t.direction, pnl: t.pnl })));
}