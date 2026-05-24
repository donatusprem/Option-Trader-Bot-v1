import { BacktestEngineV5 } from './src/analytics/backtest-v5.js';
import path from 'path';
import fs from 'fs';

process.env.LOG_LEVEL = 'error';
import { createWriteStream } from 'fs';

const spotPath = path.resolve('data_bank/historical/nifty_spot_minute_wfa.json');
const vixPath = path.resolve('data_bank/historical/india_vix_minute_wfa.json');
const fiiPath = path.resolve('data_bank/historical/fii_historical.json');

const minuteData = JSON.parse(fs.readFileSync(spotPath, 'utf8')).candles.map(c => ({ ...c, date: new Date(c.date) }));

const vixMap = new Map();
const vixData = JSON.parse(fs.readFileSync(vixPath, 'utf8')).candles;
vixData.forEach(c => vixMap.set(c.date, c.close));

const fiiHistory = fs.existsSync(fiiPath) ? JSON.parse(fs.readFileSync(fiiPath, 'utf8')) : {};

const states = await BacktestEngineV5.precomputeState(minuteData, vixMap, fiiHistory, null);

const total = states.length;
const regimeCounts = {};
for (const s of states) {
  const r = s.regime || 'null';
  regimeCounts[r] = (regimeCounts[r] || 0) + 1;
}
console.log(`Total states: ${total}`);
console.log('Regime distribution:', JSON.stringify(regimeCounts, null, 2));

// Time-filtered (9:30-15:15 IST = 570-915 UTC)
const tradingStates = states.filter(s => {
  const tMin = s.bar.date.getUTCHours() * 60 + s.bar.date.getUTCMinutes();
  return tMin >= 570 && tMin < 915;
});
const tsCounts = {};
for (const s of tradingStates) {
  const r = s.regime || 'null';
  tsCounts[r] = (tsCounts[r] || 0) + 1;
}
console.log(`\nTrading-window states: ${tradingStates.length}`);
console.log('Trading regime distribution:', JSON.stringify(tsCounts, null, 2));

// Count directional (allow trades)
const directional = tradingStates.filter(s => ['TRENDING_UP','TRENDING_DOWN','BREAKOUT'].includes(s.regime)).length;
console.log(`\nDirectional (would pass gate): ${directional} / ${tradingStates.length} = ${(directional/tradingStates.length*100).toFixed(1)}%`);

// Show first few non-null regime values
const sample = states.slice(0, 200).filter(s => s.regime !== null).slice(0, 10);
console.log('\nFirst 10 states with regime:');
for (const s of sample) {
  console.log(`  ${s.bar.date.toISOString()} → ${s.regime} (ADX: ${s.regimeFeatures?.adx?.toFixed(1)}, slope: ${s.regimeFeatures?.emaSlope})`);
}