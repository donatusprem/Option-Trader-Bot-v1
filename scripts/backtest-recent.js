/**
 * Backtest Recent — runs the last 30 days of data against our new "Active Intraday" settings.
 */

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger } from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('BacktestRecent');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    log.info('Authenticating for historical data fetch...');
    const token = await authenticator.generateSession();
    kite.setAccessToken(token);

    const engine = new BacktestEngine(kite);

    const today = new Date().toISOString().split('T')[0];
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    const fromDate = thirtyDaysAgo.toISOString().split('T')[0];

    const params = {
      fromDate,
      toDate: today,
      interval: '5minute', 
      signalThreshold: 4,    
      adxThreshold: 15,      
      avoidFirstHour: false, 
      maxVwapDist: 1.0,     
      requiredConfirmations: 2,
      minVolumeMultiple: 0.9,
      strikeMode: 'ITM',
      otmOffset: 1,
      capital: 40000,
      positionPct: 90,      
      maxLots: 5,
      stopLossPct: 12,
      targetProfitPct: 25,
      weeklyExpiry: 'Tuesday'
    };

    log.info(`\n🚀 RUNNING RECENT BACKTEST (Last 30 Days)`);
    log.info(`Settings: Threshold=6, ADX=20, FirstHour=Allow, VWAPDist=0.6%`);
    
    const results = await engine.run(params);
    
    console.log('\n--- PERFORMANCE SUMMARY (30 DAYS) ---');
    console.log(`Total Trades:   ${results.metrics.totalTrades}`);
    if (results.metrics.totalTrades > 0) {
      console.log(`Win Rate:       ${results.metrics.winRate}%`);
      console.log(`Total P&L:      ₹${results.metrics.totalPnl}`);
      console.log(`Return:         ${results.metrics.returnPct}%`);
      console.log(`Max Drawdown:   ${results.metrics.maxDrawdownPct}%`);
      console.log(`Profit Factor:  ${results.metrics.profitFactor}`);
      console.log(`By Reason:      ${JSON.stringify(results.metrics.byReason)}`);
    } else {
      console.log(`Message:        ${results.metrics.message}`);
    }
    console.log('---------------------------\n');

  } catch (err) {
    log.error('Backtest failed', { error: err.message });
  }
}

run();
