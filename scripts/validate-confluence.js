/**
 * Validation Script: Confluence Engine v3
 * 
 * Runs a 1-month backtest using the new Confluence Engine logic
 * on institutional data bank.
 */

import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('Validate-Confluence');

async function validate() {
  log.info('--- Starting Confluence Engine Validation ---');

  const engine = new BacktestEngineV5(null, DirectionalStrategy);
  
  const results = await engine.run({
    fromDate: '2022-07-01',
    toDate: '2022-08-01',
    interval: 'minute',
    confluenceMode: true, // Enable V3
    capital: 100000,
    customConfig: {
      exitRules: {
        targetProfitPct: 80,
        trailingStopPct: 15,
        trailingActivationPct: 25
      }
    }
  });

  console.log('\n--- Backtest Results (v3 Confluence) ---');
  console.log(`Total Trades: ${results.metrics.totalTrades}`);
  console.log(`Win Rate: ${results.metrics.winRate.toFixed(2)}%`);
  console.log(`Total PnL: ₹${results.metrics.totalPnl.toFixed(0)}`);
  console.log(`Return: ${results.metrics.returnPct.toFixed(2)}%`);
  
  console.log('\n--- Rejections ---');
  console.log('Setup Rejections:', results.rejections.setup);
  console.log('Engine Rejections:', results.rejections.engine);

  if (results.trades.length > 0) {
    console.log('\nTop 3 Trades:');
    results.trades.slice(0, 3).forEach(t => {
      console.log(`- ${t.timestamp}: ${t.setup} ${t.direction} | PnL: ₹${t.pnl.toFixed(0)} | Reason: ${t.exitReason}`);
    });
  }
}

validate().catch(console.error);
