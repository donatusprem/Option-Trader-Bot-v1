import { BacktestEngineV5 } from './src/analytics/backtest-v5.js';
import path from 'path';
import fs from 'fs';

const spotPath = path.resolve('data_bank/historical/nifty_spot_minute_wfa.json');
const vixPath = path.resolve('data_bank/historical/india_vix_minute_wfa.json');
const fiiPath = path.resolve('data_bank/historical/fii_historical.json');

const minuteData = JSON.parse(fs.readFileSync(spotPath, 'utf8')).candles.map(c => ({ ...c, date: new Date(c.date) }));
const vixMap = new Map();
JSON.parse(fs.readFileSync(vixPath, 'utf8')).candles.forEach(c => vixMap.set(c.date, c.close));
const fiiHistory = fs.existsSync(fiiPath) ? JSON.parse(fs.readFileSync(fiiPath, 'utf8')) : {};

const fromDate = '2022-01-01';
const toDate = '2022-01-03';
const filtered = minuteData.filter(c => {
  const d = c.date.toISOString().split('T')[0];
  return d >= fromDate && d <= toDate;
});

const states = await BacktestEngineV5.precomputeState(filtered, vixMap, fiiHistory, null);

const regimeCounts = {};
for (const s of states) {
  const r = s.regime || 'null';
  regimeCounts[r] = (regimeCounts[r] || 0) + 1;
}
console.log('Regime distribution:', JSON.stringify(regimeCounts));

const trading = states.filter(s => {
  const t = s.bar.date.getUTCHours() * 60 + s.bar.date.getUTCMinutes();
  return t >= 570 && t < 915;
});
const tCounts = {};
for (const s of trading) {
  const r = s.regime || 'null';
  tCounts[r] = (tCounts[r] || 0) + 1;
}
console.log(`Trading-window: ${trading.length} states`, JSON.stringify(tCounts));

const triggers = trading.filter(s => s.structure?.ltf?.trigger);
console.log(`Trading with LTF trigger: ${triggers.length}`);

const directional = trading.filter(s => ['TRENDING_UP','TRENDING_DOWN','BREAKOUT'].includes(s.regime));
console.log(`Directional (pass gate): ${directional.length}`);
const directionalWithTrigger = trading.filter(s =>
  ['TRENDING_UP','TRENDING_DOWN','BREAKOUT'].includes(s.regime) && s.structure?.ltf?.trigger
);
console.log(`Directional + trigger: ${directionalWithTrigger.length}`);

const sample = trading.filter(s => s.structure?.ltf?.trigger && ['TRENDING_UP','TRENDING_DOWN','BREAKOUT'].includes(s.regime)).slice(0,5);
console.log('\nSample:');
for (const s of sample) {
  console.log(`  ${s.bar.date.toISOString()} | ${s.regime} | ${s.structure.ltf.trigger?.direction} | htf=${s.structure.htf?.bias}`);
}