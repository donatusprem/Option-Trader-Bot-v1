/**
 * Parameter Optimizer — runs a grid search over multiple configurations
 * to find the most profitable institutional setup.
 */

import 'dotenv/config';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger } from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('Optimizer');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    log.info('Authenticating...');
    const token = await authenticator.generateSession();
    kite.setAccessToken(token);

    const engine = new BacktestEngine(kite);
    const today = new Date().toISOString().split('T')[0];
    const threeMonthsAgo = new Date();
    threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
    const fromDate = threeMonthsAgo.toISOString().split('T')[0];

    const thresholds = [7, 9, 11];
    const confirmations = [3, 4, 5];
    const vwapDistances = [0.2, 0.4];

    const results = [];

    log.info(`Starting Grid Search: ${thresholds.length * confirmations.length * vwapDistances.length} combinations...`);

    for (const threshold of thresholds) {
      for (const conf of confirmations) {
        for (const dist of vwapDistances) {
          const name = `T${threshold}_C${conf}_D${dist}`;
          log.info(`Testing: ${name}`);

          const backtest = await engine.run({
            fromDate,
            toDate: today,
            interval: '5minute',
            signalThreshold: threshold,
            requiredConfirmations: conf,
            maxVwapDist: dist, // This will be used by our updated engine
            capital: 12000,
            positionPct: 20
          });

          results.push({
            name,
            threshold,
            conf,
            dist,
            trades: backtest.metrics.totalTrades,
            winRate: backtest.metrics.winRate,
            pnl: backtest.metrics.totalPnl,
            profitFactor: backtest.metrics.profitFactor,
            drawdown: backtest.metrics.maxDrawdownPct
          });
        }
      }
    }

    // Sort by Total PnL desc
    results.sort((a, b) => b.pnl - a.pnl);

    console.log('\n' + '='.repeat(80));
    console.log('TOP 5 CONFIGURATIONS FOUND');
    console.log('='.repeat(80));
    console.table(results.slice(0, 5));
    console.log('='.repeat(80));

  } catch (err) {
    log.error('Optimization failed', { error: err.message });
  }
}

run();
