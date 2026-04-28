/**
 * Vertical Spread Backtest Runner — Simulation for ₹25k account.
 */

import 'dotenv/config';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import KiteClient from '../src/core/kite-client.js';
import { BacktestEngine } from '../src/analytics/backtest.js';
import { createLogger }                    from '../src/utils/logger.js';
import KiteAuthenticator from '../src/auth/auto-login.js';

const log = createLogger('SpreadBacktest');
const REPORT_DIR = path.resolve('data/backtests');

async function run() {
  const kite = new KiteClient();
  const authenticator = new KiteAuthenticator();

  try {
    log.info('Authenticating...');
    try {
      const cached = kite.loadAccessToken();
      if (cached) {
        log.info('Using cached Kite token');
      } else {
        const token = await authenticator.generateSession();
        kite.setAccessToken(token);
      }
    } catch (e) {}

    const { default: VerticalSpreadStrategy } = await import('../src/strategies/vertical-spread.js');
    const engine = new BacktestEngine(kite, VerticalSpreadStrategy);

    const daysArg = process.argv.find(arg => arg.startsWith('--days='));
    const days = daysArg ? parseInt(daysArg.split('=')[1]) : 30; 
    
    // Capital fixed to ₹25,000 for spread verification
    const capital = 25000;
    const today = new Date().toISOString().split('T')[0];
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);
    const fromDate = startDate.toISOString().split('T')[0];

    const scenario = {
      name: `Vertical Spread Sniper (Capital ₹25,000)`,
      params: {
        fromDate,
        toDate: today,
        interval: 'minute',
        capital,
        positionPct: 20, // Low margin usage per trade
        slippagePct: 1.0 // 1% total for both legs
      }
    };

    log.info(`\n🚀 RUNNING SPREAD SCENARIO: ${scenario.name}`);
    
    const results = await engine.run(scenario.params);
    
    const report = {
      generatedAt: new Date().toISOString(),
      range: { fromDate, toDate: today },
      scenarios: [{
        name: scenario.name,
        params: scenario.params,
        metrics: results.metrics,
        trades: results.trades,
        candleCount: results.candleCount
      }]
    };

    console.log('\n--- VERTICAL SPREAD SUMMARY ---');
    console.log(`Total Trades:   ${results.metrics.totalTrades}`);
    console.log(`Win Rate:       ${results.metrics.winRate}%`);
    console.log(`Total P&L:      ₹${results.metrics.totalPnl}`);
    console.log(`Return:         ${results.metrics.returnPct}%`);
    console.log(`Max Drawdown:   ${results.metrics.maxDrawdownPct}%`);
    console.log(`Exit Reasons:   ${JSON.stringify(results.metrics.byReason)}`);
    console.log('-------------------------------\n');

    if (!existsSync(REPORT_DIR)) mkdirSync(REPORT_DIR, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const reportPath = path.join(REPORT_DIR, `spread-backtest-${stamp}.json`);
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(`Report saved: ${reportPath}`);

  } catch (err) {
    log.error('Backtest failed', { error: err.message, stack: err.stack });
  }
}

run();
