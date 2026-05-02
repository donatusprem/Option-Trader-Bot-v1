/**
 * Performance Smoke Test — BacktestEngineV5
 */
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger } from '../src/utils/logger.js';

const log = createLogger('SmokeTest-V5');

async function run() {
  log.info("Starting performance smoke test...");
  const start = Date.now();

  const engine = new BacktestEngineV5(null, DirectionalStrategy);
  
  try {
    // Run on a 6-month slice first to gauge speed
    const results = await engine.run({
      fromDate: '2025-01-01',
      toDate: '2025-06-01',
      capital: 50000,
      weeklyExpiry: 'Thursday'
    });

    const duration = (Date.now() - start) / 1000;
    log.info(`✅ Smoke test completed in ${duration.toFixed(2)}s`);
    log.info("Rejection stats:", results.rejections);
    
    if (results.metrics.totalTrades > 0) {
      log.info(`Results:`, {
        trades: results.trades.length,
        winRate: results.metrics.winRate.toFixed(1) + '%',
        totalPnl: '₹' + results.metrics.totalPnl.toFixed(0),
        return: results.metrics.returnPct.toFixed(1) + '%'
      });
    } else {
      log.warn("No trades taken.");
    }

    if (results.trades.length > 0) {
      log.info("Sample Trade:", {
        date: results.trades[0].entryDate,
        setup: results.trades[0].setup,
        pnl: results.trades[0].pnl.toFixed(0)
      });
    }

  } catch (err) {
    log.error("Smoke test failed:", err);
  }
}

run();
