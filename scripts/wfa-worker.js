import { parentPort } from 'worker_threads';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

setLogSilent(true);

parentPort.on('message', async (msg) => {
  if (msg.type === 'RUN_CHUNK') {
    const { workerId, chunk, fromDate, toDate } = msg;
    const results = [];

    try {
      const engine = new BacktestEngineV5(null, DirectionalStrategy);

      for (let i = 0; i < chunk.length; i++) {
        const params = chunk[i];

        const customConfig = JSON.parse(JSON.stringify(strategyConfig.directional));
        customConfig.indicators = { ...customConfig.indicators, ...params };

        const result = await engine.run({
          fromDate,
          toDate,
          capital: 100000,
          weeklyExpiry: 'Thursday',
          customConfig,
          confluenceMode: true, // Enable V3
          useQLearning: true,   // Enable AI Exit
        });

        const trades = result.trades;
        const m = result.metrics;
        const totalPnl = m.totalPnl || 0;

        // Profit factor — V5's _computeMetrics doesn't emit one, derive here.
        let grossWin = 0, grossLoss = 0;
        for (const t of trades) {
          if (t.pnl > 0) grossWin += t.pnl;
          else grossLoss += -t.pnl;
        }
        const pf = grossLoss > 0 ? grossWin / grossLoss : (grossWin > 0 ? 99 : 0);

        // Max consecutive losses
        let maxConsLoss = 0, currentLosses = 0;
        for (const t of trades) {
          if (t.pnl < 0) {
            currentLosses++;
            if (currentLosses > maxConsLoss) maxConsLoss = currentLosses;
          } else {
            currentLosses = 0;
          }
        }

        // Same gate as the old worker so cross-engine comparisons stay honest:
        // PF >= 1.3 AND maxConsLoss <= 4. Score = expectancy × trades.
        let score = 0;
        if (pf >= 1.3 && maxConsLoss <= 4 && trades.length > 0) {
          score = totalPnl;
        }

        // Gate-failure attribution: which condition disqualified this combo?
        // Exposes the funnel so we can see whether to loosen gate vs change strategy.
        let gateFailReason = null;
        if (score === 0) {
          if (trades.length === 0) gateFailReason = 'no_trades';
          else if (pf < 1.3) gateFailReason = `pf_low(${pf.toFixed(2)})`;
          else if (maxConsLoss > 4) gateFailReason = `cons_loss_high(${maxConsLoss})`;
          else gateFailReason = 'unknown';
        }

        results.push({
          params,
          score,
          pf,
          maxConsLoss,
          totalPnl,
          winRate: m.winRate || 0,
          trades: trades.length,
          gateFailReason,
          rejections: result.rejections, // { setup: {...}, engine: {...} }
        });
      }

      parentPort.postMessage({ type: 'CHUNK_RESULT', workerId, results });
    } catch (err) {
      parentPort.postMessage({ type: 'ERROR', workerId, error: err.message, stack: err.stack });
    }
  }
});
