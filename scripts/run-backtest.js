/**
 * CLI Backtest Runner — executes the strategy against the last 3 months of data.
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger }                    from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('BacktestCLI');
const REPORT_DIR = path.resolve('data/backtests');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    // 1. Auth
    log.info('Authenticating...');
    const token = await authenticator.generateSession();
    kite.setAccessToken(token);

    // 2. Setup Engine
    const engine = new BacktestEngine(kite);

    // 3. Define Scenarios
    const daysArg = process.argv.find(arg => arg.startsWith('--days='));
    const days = daysArg ? parseInt(daysArg.split('=')[1]) : 30; // default 30 days for faster check

    const today = new Date().toISOString().split('T')[0];
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    const fromDate = startDate.toISOString().split('T')[0];

    const scenarios = [
      {
        name: 'NAD Sniper v2.1 (Score 8, ITM-3, SL 8%, TP 25%)',
        params: {
          fromDate,
          toDate: today,
          interval: '5minute', 
          signalThreshold: 8,
          adxThreshold: 20,
          requiredConfirmations: 3,
          strikeMode: 'ITM',
          otmOffset: 3,
          capital: 12000,
          positionPct: 15,
          maxLots: 1,
          stopLossPct: 8,
          targetProfitPct: 25
        }
      }
    ];

    // 4. Execute
    const report = {
      generatedAt: new Date().toISOString(),
      range: { fromDate, toDate: today },
      warnings: [
        'Current backtest uses NIFTY spot candles and synthetic option pricing, not real option candle bid/ask data.',
        'Use these results for strategy filtering only, not final live deployment approval.'
      ],
      scenarios: []
    };

    for (const scenario of scenarios) {
      log.info(`\n🚀 RUNNING SCENARIO: ${scenario.name}`);
      log.info(`Range: ${fromDate} to ${today}`);
      
      const results = await engine.run(scenario.params);
      report.scenarios.push({
        name: scenario.name,
        params: scenario.params,
        metrics: results.metrics,
        candleCount: results.candleCount
      });
      
      console.log('\n--- PERFORMANCE SUMMARY ---');
      console.log(`Total Trades:   ${results.metrics.totalTrades}`);
      if (results.metrics.totalTrades === 0) {
        console.log(`Message:        ${results.metrics.message}`);
        console.log('---------------------------\n');
        continue;
      }
      console.log(`Win Rate:       ${results.metrics.winRate}%`);
      console.log(`Total P&L:      ₹${results.metrics.totalPnl}`);
      console.log(`Return:         ${results.metrics.returnPct}%`);
      console.log(`Max Drawdown:   ${results.metrics.maxDrawdownPct}%`);
      console.log(`Profit Factor:  ${results.metrics.profitFactor}`);
      console.log(`Exit Reasons:   ${JSON.stringify(results.metrics.byReason)}`);
      console.log('---------------------------\n');
    }

    if (!existsSync(REPORT_DIR)) {
      mkdirSync(REPORT_DIR, { recursive: true });
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportPath = path.join(REPORT_DIR, `backtest-${stamp}.json`);
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`Report saved: ${reportPath}`);

  } catch (err) {
    log.error('Backtest failed', { error: err.message, stack: err.stack });
  }
}

run();
