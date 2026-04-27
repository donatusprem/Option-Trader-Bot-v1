// One-off verification harness: runs the backtest at the user's actual ₹12k
// scale and prints a tight summary so we can confirm the exit-rule refactor
// produces sane numbers. Not part of production.

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';

const kite = new KiteClient();

const today = new Date().toISOString().split('T')[0];
const from = new Date(Date.now() - 60 * 86400e3).toISOString().split('T')[0];
const eng = new BacktestEngine(kite);

const scenario = process.env.SCENARIO || '12k-otm2';
const params = {
  '12k-otm2':  { capital: 12000,  strikeMode: 'OTM', otmOffset: 2 },
  '100k-atm':  { capital: 100000, strikeMode: 'ATM', otmOffset: 0 },
}[scenario];

const r = await eng.run({
  fromDate: from,
  toDate: today,
  interval: 'minute',
  ...params,
  slippagePct: 0.5,
});

console.log(`\n=== AUDIT VERIFY (${scenario}, 60d) ===`);
console.log('Trades:        ', r.metrics.totalTrades);
if (r.metrics.totalTrades > 0) {
  console.log('Win Rate:      ', r.metrics.winRate, '%');
  console.log('Total P&L:     ', '₹' + r.metrics.totalPnl);
  console.log('Return:        ', r.metrics.returnPct + '%');
  console.log('Avg Win / Loss:', '₹' + r.metrics.avgWin + ' / ' + '₹' + r.metrics.avgLoss);
  console.log('Profit Factor: ', r.metrics.profitFactor);
  console.log('Max DD:        ', r.metrics.maxDrawdownPct + '%');
  console.log('Exit reasons:  ', JSON.stringify(r.metrics.byReason));
  const dirs = r.trades.reduce((a, t) => { a[t.optionType] = (a[t.optionType] || 0) + 1; return a; }, {});
  console.log('Direction mix: ', JSON.stringify(dirs));
}
if (r.rejections) {
  console.log('Rejection map: ', JSON.stringify(r.rejections));
}
console.log('\n--- Trade detail ---');
for (const t of r.trades) {
  console.log(
    `${t.exitDate} ${t.optionType} K=${t.strike}  entry=₹${t.entryPrice.toFixed(1)}  exit=₹${t.exitPrice.toFixed(1)}  spotEntry=${t.spot?.toFixed?.(0)}  spotSL=${t.stopLossIndex?.toFixed?.(0)}  spotTGT=${t.targetIndex?.toFixed?.(0)}  pnl=₹${t.pnl}  ${t.exitReason}  ${t.setupType||t.setup}/${t.ltfTrigger||''}`
  );
}
console.log();
process.exit(0);
