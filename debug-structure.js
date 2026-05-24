import fs from 'fs';
import path from 'path';
const ROOT = path.resolve('');

const all = JSON.parse(fs.readFileSync(ROOT + '/data_bank/historical/nifty_5minute_full.json', 'utf8'));
const { StructureDetector } = await import(ROOT + '/src/analytics/structure-detector.js');
const { RegimeDetectorV2 } = await import(ROOT + '/src/analytics/regime-detector-v2.js');
const { invalidateRegimeConfigCache } = await import(ROOT + '/src/config/regimeConfig.js');
invalidateRegimeConfigCache();

const reg = new RegimeDetectorV2();
const sd = new StructureDetector();

const start = all.findIndex(c => c.date >= '2022-01-01T03:45:00');
const end   = all.findIndex(c => c.date >= '2022-07-01T06:00:00');
const slice = all.slice(start, end);

let htfNone = 0, htfBull = 0, htfBear = 0, htfSMA = 0, htfUndef = 0;
let ltfFires = 0, regimeTrending = 0, regimeRange = 0;

for (let i = 0; i < slice.length; i += 5) {
  if (i < 60) continue;
  const m1 = slice.slice(Math.max(0, i-60), i+1).map(c => ({ date: new Date(c.date), open: c.open, high: c.high, low: c.low, close: c.close }));
  const m5 = slice.slice(Math.max(0, i-500), i+1).filter((_,j) => j % 5 === 4).map(c => ({ date: new Date(c.date), open: c.open, high: c.high, low: c.low, close: c.close }));
  const m15 = m5.filter((_,j) => j % 3 === 2);
  const view = { m1, m5, m15 };

  const structure = sd.analyzeMultiTF(view);
  if (structure.htf.bias === 'NONE') htfNone++;
  else if (structure.htf.bias === 'BULL') htfBull++;
  else if (structure.htf.bias === 'BEAR') htfBear++;
  else if (structure.htf.structure === 'SMA_TREND') htfSMA++;
  else htfUndef++;

  if (structure.ltf?.trigger) ltfFires++;

  if (m5.length >= 50) {
    const rv = reg.detectWithRules(m5, 16);
    if (['TRENDING_UP','TRENDING_DOWN','BREAKOUT'].includes(rv.regime)) regimeTrending++;
    else regimeRange++;
  }
}

const total = htfNone + htfBull + htfBear + htfSMA + htfUndef;
const regimeTotal = regimeTrending + regimeRange;
console.log('HTF bias (5-min sampling, 6mo):');
console.log('  NONE:', htfNone, '(' + (htfNone/total*100).toFixed(1) + '%)');
console.log('  BULL:', htfBull, '(' + (htfBull/total*100).toFixed(1) + '%)');
console.log('  BEAR:', htfBear, '(' + (htfBear/total*100).toFixed(1) + '%)');
console.log('  SMA_TREND:', htfSMA, '(' + (htfSMA/total*100).toFixed(1) + '%)');
console.log('  UNDEF:', htfUndef);
console.log('LTF triggers fired:', ltfFires, '(' + (ltfFires/total*100).toFixed(1) + '%)');
console.log('Regime trending:', regimeTrending, '(' + (regimeTrending/regimeTotal*100).toFixed(1) + '%)');
console.log('Regime range:', regimeRange, '(' + (regimeRange/regimeTotal*100).toFixed(1) + '%)');
console.log('');
console.log('KEY: htfNone bars cannot produce LTF triggers. Even if regime fires, no structure trigger = no setup.');