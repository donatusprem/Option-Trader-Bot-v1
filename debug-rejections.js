import fs from 'fs';
const all = JSON.parse(fs.readFileSync('data_bank/historical/nifty_5minute_full.json', 'utf8'));
const { StructureDetector } = await import('./src/analytics/structure-detector.js');
const { RegimeDetectorV2 } = await import('./src/analytics/regime-detector-v2.js');
const { invalidateRegimeConfigCache } = await import('./src/config/regimeConfig.js');
invalidateRegimeConfigCache();

const reg = new RegimeDetectorV2();
const sd = new StructureDetector();

const start = all.findIndex(c => c.date >= '2022-01-01T03:45:00');
const end   = all.findIndex(c => c.date >= '2022-07-01T06:00:00');
const slice = all.slice(start, end);

const adxAtTrigger = [];
for (let i = 0; i < slice.length; i++) {
  if (i < 60) continue;
  const m1 = slice.slice(Math.max(0, i-60), i+1).map(c => ({ date: new Date(c.date), open: c.open, high: c.high, low: c.low, close: c.close }));
  const m5 = slice.slice(Math.max(0, i-500), i+1).filter((_,j) => j % 5 === 4).map(c => ({ date: new Date(c.date), open: c.open, high: c.high, low: c.low, close: c.close }));
  const m15 = m5.filter((_,j) => j % 3 === 2);
  const view = { m1, m5, m15 };
  const structure = sd.analyzeMultiTF(view);
  if (structure.ltf?.trigger && m5.length >= 50) {
    const rv = reg.detectWithRules(m5, 16);
    adxAtTrigger.push(rv.features.adx);
  }
}

const sorted = [...adxAtTrigger].sort((a,b) => a-b);
function pct(p) {
  const idx = Math.floor((p/100)*(sorted.length-1));
  return sorted[idx];
}

console.log('ADX at trigger bars (n=' + sorted.length + '):');
console.log('  P10    P25    P40    P50    P60    P75    P90');
console.log('  %6.1f  %6.1f  %6.1f  %6.1f  %6.1f  %6.1f  %6.1f', pct(10), pct(25), pct(40), pct(50), pct(60), pct(75), pct(90));

const current = 28.2;
const belowCurrent = sorted.filter(v => v < current).length;
console.log('');
console.log('Current adxTrend=28.2: ' + belowCurrent + '/' + sorted.length + ' (' + (belowCurrent/sorted.length*100).toFixed(1) + '%) below threshold');
console.log('  → These trigger bars have ADX < 28.2 → RANGE rejection');

const thresholds = [15, 18, 20, 22, 24, 25, 26, 28, 30];
console.log('');
console.log('What if adxTrend was...');
for (const t of thresholds) {
  const pass = sorted.filter(v => v >= t).length;
  console.log('  adxTrend=' + t + ' → ' + pass + '/' + sorted.length + ' pass (' + (pass/sorted.length*100).toFixed(1) + '%)');
}