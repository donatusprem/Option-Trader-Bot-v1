import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger, setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };
import { writeFileSync, mkdirSync, existsSync } from 'fs';
import path from 'path';

const log = createLogger('OptimizeTrendContinuation');

async function run() {
  log.info("Starting Trend-Continuation parameter grid search...");

  // Grid values (explore different combinations of stop loss and reward target)
  const atrMults = [1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5];
  const rrTargets = [1.5, 1.75, 2.0, 2.25, 2.5, 2.75, 3.0];
  
  const combos = [];
  for (const atrMult of atrMults) {
    for (const rrTarget of rrTargets) {
      combos.push({ atrMult, rrTarget });
    }
  }

  log.info(`Generated ${combos.length} parameter combinations. Running backtests...`);

  const results = [];
  const engine = new BacktestEngineV5(null, DirectionalStrategy);

  const fromDate = '2025-01-01';
  const toDate = '2025-06-01';

  let count = 0;
  setLogSilent(true);
  for (const combo of combos) {
    count++;
    log.info(`[${count}/${combos.length}] Testing atrMult: ${combo.atrMult}, rrTarget: ${combo.rrTarget}...`);

    // Override the directional strategy config
    const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
    customConfig.trendContinuationMode = true;
    customConfig.simpleMode = false;
    customConfig.trendContinuation = {
      atrMult: combo.atrMult,
      rrTarget: combo.rrTarget
    };

    try {
      const result = await engine.run({
        fromDate,
        toDate,
        capital: 50000,
        weeklyExpiry: 'Thursday',
        customConfig
      });

      const trades = result.trades;
      const m = result.metrics;

      let grossWin = 0, grossLoss = 0, wins = 0, losses = 0;
      for (const t of trades) {
        if (t.pnl > 0) {
          grossWin += t.pnl;
          wins++;
        } else {
          grossLoss += -t.pnl;
          losses++;
        }
      }
      const pf = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 10 : 0);
      const winRatePct = trades.length > 0 ? (wins / trades.length) * 100 : 0;

      results.push({
        atrMult: combo.atrMult,
        rrTarget: combo.rrTarget,
        trades: trades.length,
        winRate: winRatePct,
        totalPnl: m.totalPnl || 0,
        returnPct: m.returnPct || 0,
        profitFactor: pf,
        maxDrawdown: m.maxDrawdownPct || 0
      });

    } catch (err) {
      log.error(`Combo failed for atrMult=${combo.atrMult}, rrTarget=${combo.rrTarget}:`, err);
    }
  }
  setLogSilent(false);

  // Sort by Total PnL descending
  results.sort((a, b) => b.totalPnl - a.totalPnl);

  // Print results comparison
  console.log("\n=================== GRID SEARCH RESULTS ===================");
  console.log("Rank | atrMult | rrTarget | Trades | Win Rate | Net P&L | Return % | Profit Factor");
  console.log("---------------------------------------------------------------------------------");
  results.slice(0, 15).forEach((r, idx) => {
    console.log(
      `${String(idx + 1).padStart(4)} | ` +
      `${r.atrMult.toFixed(2).padStart(7)} | ` +
      `${r.rrTarget.toFixed(2).padStart(8)} | ` +
      `${String(r.trades).padStart(6)} | ` +
      `${r.winRate.toFixed(1).padStart(7)}% | ` +
      `₹${r.totalPnl.toFixed(0).padStart(7)} | ` +
      `${r.returnPct.toFixed(1).padStart(7)}% | ` +
      `${r.profitFactor.toFixed(2).padStart(13)}`
    );
  });
  console.log("===========================================================\n");

  // Save report
  const REPORT_DIR = path.resolve('data/grid_search');
  if (!existsSync(REPORT_DIR)) {
    mkdirSync(REPORT_DIR, { recursive: true });
  }
  const reportPath = path.join(REPORT_DIR, `trend-continuation-grid-${Date.now()}.json`);
  writeFileSync(reportPath, JSON.stringify(results, null, 2));
  log.info(`Detailed results saved to ${reportPath}`);
}

run();
