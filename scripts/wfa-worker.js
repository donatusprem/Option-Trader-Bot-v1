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
         * ROBUSTNESS INJECTION - ANTI-OVERFITTING:
         * 1. Min Trades raised to 15 (statistically significant sample)
         * 2. Max Consecutive Losses ≤ 5 (risk control)
         * 3. Expectancy must be positive AND consistent
         * 4. WFOE sanity check: OOS shouldn't deviate wildly from IS
         * 5. Sample size bonus via log10(trades) - rewards more trades
         */
        let score = 0;
        // Anti-overfit thresholds
        const MIN_PF = 1.3;       // PF threshold (avoid PF=1.15 lucky wins)
        const MIN_TRADES = 15;   // Statistically significant sample
        const MAX_CONS_LOSS = 5;  // Risk control
        const MIN_OOS_TRADES = 8; // Minimum OOS sample for validation
        
        if (trades.length >= MIN_TRADES) {
          const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);
          
          // OVERFITTING CHECK 1: Positive expectancy
          if (expectancy > 0 && pf >= MIN_PF && maxConsLoss <= MAX_CONS_LOSS) {
            // OVERFITTING CHECK 2: WFOE shouldn't exceed 3x (unrealistic returns)
            // OOS trades must be ≥ 8 for valid comparison
            const oosTrades = oosMetrics?.trades || 0;
            if (oosTrades >= MIN_OOS_TRADES) {
              const wfoe = oosMetrics.wfoe || 0;
              if (wfoe > 3) {
                // Likely overfitting - reject unrealistic OOS returns
                gateFailReason = `overfit_wfoe(${wfoe.toFixed(2)})`;
              } else {
                score = expectancy * Math.log10(trades.length);
              }
            } else {
              // No OOS data - still allow but with lower score
              score = expectancy * Math.log10(trades.length) * 0.5;
            }
          }
        }

        // Gate-failure attribution: which condition disqualified this combo?
        let gateFailReason = null;
        if (score <= 0) {
          if (trades.length < MIN_TRADES) gateFailReason = `low_sample(${trades.length})`;
          else if (pf < MIN_PF) gateFailReason = `pf_weak(${pf.toFixed(2)})`;
          else if (maxConsLoss > MAX_CONS_LOSS) gateFailReason = `high_risk(cons_loss:${maxConsLoss})`;
          else if (totalPnl <= 0) gateFailReason = 'not_profitable';
          else if (oosMetrics?.wfoe > 3) gateFailReason = `overfit_wfoe(${oosMetrics.wfoe.toFixed(2)})`;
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
