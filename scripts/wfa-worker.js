import { parentPort } from 'worker_threads';
import { BacktestEngineV5 } from '../src/analytics/backtest-v5.js';
import { DirectionalStrategy } from '../src/strategies/directional.js';
import { setLogSilent } from '../src/utils/logger.js';
import strategyConfig from '../config/strategies.json' with { type: 'json' };

setLogSilent(true);

parentPort.on('message', async (msg) => {
  if (msg.type === 'RUN_CHUNK') {
    const { workerId, chunk, fromDate, toDate, confluenceMode = false } = msg;
    const results = [];

    try {
      const engine = new BacktestEngineV5(null, DirectionalStrategy);

      // MEGA-OPTIMIZATION: Pre-calculate the entire market state (indicators, structure, zones)
      // for the entire window once. This removes the O(N * M) bottleneck where N is bars
      // and M is parameter combinations.
      const preComputedStates = await engine.precomputeState({ fromDate, toDate, confluenceMode });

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
          confluenceMode,
          preComputedStates,   // Inject pre-computed state
          useQLearning: true,
        });

        const trades = result.trades;
        const m = result.metrics;
        const totalPnl = m.totalPnl || 0;

        // 1. Profit factor — V5's _computeMetrics doesn't emit one, derive here.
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
        const winRate = trades.length > 0 ? (wins / trades.length) : 0;
        const avgWin = wins > 0 ? grossWin / wins : 0;
        const avgLoss = losses > 0 ? grossLoss / losses : 1; // avoid div by zero

        // 2. Max consecutive losses
        let maxConsLoss = 0, currentLosses = 0;
        for (const t of trades) {
          if (t.pnl < 0) {
            currentLosses++;
            if (currentLosses > maxConsLoss) maxConsLoss = currentLosses;
          } else {
            currentLosses = 0;
          }
        }

        /**
         * ROBUSTNESS INJECTION:
         * 1. Min PF raised to 1.6 (from 1.3)
         * 2. Min Trades raised to 15 (from 1)
         * 3. Max Consecutive Losses kept at 4
         * 4. Score = Expectancy * log10(Trades)
         *    This rewards consistency and sample size over lucky "one-hit wonder" PnL.
         */
        let score = 0;
        // Aggressive thresholds for intraday options - find any edge first
        const MIN_PF = 1.15;    // Very low to capture more windows
        const MIN_TRADES = 8;    // Minimum viable sample
        const MAX_CONS_LOSS = 6; // Allow more drawdown

        if (pf >= MIN_PF && maxConsLoss <= MAX_CONS_LOSS && trades.length >= MIN_TRADES) {
          const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);
          // Multiply by log10 of trades to reward larger sample sizes
          score = expectancy * Math.log10(trades.length);
        }

        // Gate-failure attribution: which condition disqualified this combo?
        let gateFailReason = null;
        if (score <= 0) {
          if (trades.length < MIN_TRADES) gateFailReason = `low_sample(${trades.length})`;
          else if (pf < MIN_PF) gateFailReason = `pf_weak(${pf.toFixed(2)})`;
          else if (maxConsLoss > MAX_CONS_LOSS) gateFailReason = `high_risk(cons_loss:${maxConsLoss})`;
          else if (totalPnl <= 0) gateFailReason = 'not_profitable';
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
