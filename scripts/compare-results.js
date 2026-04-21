/**
 * Compare results for ₹15,000 vs ₹40,000 capital.
 */

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger } from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('Comparator');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();
  const token = await authenticator.generateSession();
  kite.setAccessToken(token);

  const engine = new BacktestEngine(kite);
  const today = new Date().toISOString().split('T')[0];
  const fromDate = new Date();
  fromDate.setDate(fromDate.getDate() - 30);
  const fromStr = fromDate.toISOString().split('T')[0];

  const commonParams = {
    fromDate: fromStr,
    toDate: today,
    interval: '5minute'
  };

  log.info('\n--- RUNNING 15k BACKTEST ---');
  const res15 = await engine.run({ ...commonParams, capital: 15000, positionPct: 90, maxLots: 1 });

  log.info('\n--- RUNNING 40k BACKTEST ---');
  const res40 = await engine.run({ ...commonParams, capital: 40000, positionPct: 75, maxLots: 3 });

  console.log('\n=============================================');
  console.log('       STRATEGY COMPARISON REPORT');
  console.log('=============================================');
  console.log(`Metric         | 15k Account    | 40k Account`);
  console.log(`---------------------------------------------`);
  console.log(`Total Trades   | ${res15.metrics.totalTrades.toString().padEnd(14)} | ${res40.metrics.totalTrades}`);
  console.log(`Win Rate       | ${res15.metrics.winRate.toFixed(1).padEnd(14)}% | ${res40.metrics.winRate.toFixed(1)}%`);
  console.log(`Total P&L      | ₹${res15.metrics.totalPnl.toFixed(0).padEnd(13)} | ₹${res40.metrics.totalPnl.toFixed(0)}`);
  console.log(`Return %       | ${res15.metrics.returnPct.toFixed(1).padEnd(14)}% | ${res40.metrics.returnPct.toFixed(1)}%`);
  console.log(`Max Drawdown   | ${res15.metrics.maxDrawdownPct.toFixed(1).padEnd(14)}% | ${res40.metrics.maxDrawdownPct.toFixed(1)}%`);
  console.log(`Profit Factor  | ${res15.metrics.profitFactor.toFixed(2).padEnd(14)} | ${res40.metrics.profitFactor.toFixed(2)}`);
  console.log('=============================================');
}

run();
