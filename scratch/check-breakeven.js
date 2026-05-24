import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { createLogger } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

const log = createLogger('CheckBreakeven');

// Temporarily patch DirectionalStrategy's breakeven activation logic for the test
const originalEvaluateTrendCont = DirectionalStrategy.prototype._evaluateTrendContinuation;

async function run() {
  log.info("Starting Breakeven Shield threshold experiment...");

  const engine = new BacktestEngineV5(null, DirectionalStrategy);
  const fromDate = '2025-01-01';
  const toDate = '2025-06-01';

  // Test these breakeven activation levels
  const breakevenLevels = [10, 12, 15, 20, 999]; // 999 = disabled

  const results = [];

  for (const be of breakevenLevels) {
    log.info(`Testing Breakeven Shield Activation at ${be === 999 ? 'DISABLED' : be + '%'}...`);

    // Override the directional strategy's evaluateTrendContinuation to inject the specific breakeven level
    DirectionalStrategy.prototype._evaluateTrendContinuation = async function (candles, spot, vix, referenceTs, regime = null) {
      const rec = await originalEvaluateTrendCont.call(this, candles, spot, vix, referenceTs, regime);
      if (rec) {
        rec.breakevenActivationPct = be; // Inject experimental breakeven level
      }
      return rec;
    };

    // Also override evaluateIncremental to inject breakeven level
    const originalEvaluateIncremental = DirectionalStrategy.prototype._evaluateTrendContinuationIncremental;
    DirectionalStrategy.prototype._evaluateTrendContinuationIncremental = function (...args) {
      const rec = originalEvaluateIncremental.apply(this, args);
      if (rec) {
        rec.breakevenActivationPct = be;
      }
      return rec;
    };

    const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
    customConfig.trendContinuationMode = true;
    customConfig.simpleMode = false;
    customConfig.trendContinuation = {
      atrMult: 1.25,
      rrTarget: 2.75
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
        breakeven: be,
        trades: trades.length,
        winRate: winRatePct,
        totalPnl: m.totalPnl || 0,
        returnPct: m.returnPct || 0,
        profitFactor: pf,
        exits: m.byReason || {}
      });

    } catch (err) {
      log.error(`Breakeven check failed for level=${be}:`, err);
    }
  }

  console.log("\n=================== BREAKEVEN SHIELD RESULTS ===================");
  console.log("Breakeven | Trades | Win Rate | Net P&L | Return % | Profit Factor | Exit Reasons");
  console.log("---------------------------------------------------------------------------------");
  results.forEach(r => {
    console.log(
      `${(r.breakeven === 999 ? 'Disabled' : r.breakeven + '%').padEnd(9)} | ` +
      `${String(r.trades).padStart(6)} | ` +
      `${r.winRate.toFixed(1).padStart(7)}% | ` +
      `₹${r.totalPnl.toFixed(0).padStart(7)} | ` +
      `${r.returnPct.toFixed(1).padStart(7)}% | ` +
      `${r.profitFactor.toFixed(2).padStart(13)} | ` +
      `${JSON.stringify(r.exits)}`
    );
  });
  console.log("================================================================\n");
}

run();
